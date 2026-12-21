import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import {
  AgentType,
  type Provider,
  type ProviderConfigDiagnostic,
} from '@agent-tower/shared'
import { which } from '../utils/index.js'
import { buildWindowsCmdShimCommandLine } from '../utils/process-launch.js'

const execFileAsync = promisify(execFile)
const CODEX_FALLBACK_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
const CODEX_MODEL_EXTRA_REASONING_EFFORTS: Record<string, readonly string[]> = {
  'gpt-6-sol': ['max', 'ultra'],
  'gpt-6-luna': ['max'],
}
const CODEX_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000
const CODEX_CATALOG_MAX_BUFFER = 16 * 1024 * 1024

interface CodexCatalogModel {
  slug?: string
  supported_reasoning_levels?: Array<{ effort?: string }>
}

interface CodexModelCatalog {
  models?: CodexCatalogModel[]
}

interface CatalogCache {
  expiresAt: number
  models: Map<string, string[]>
}

let catalogCache: CatalogCache | null = null
let catalogPromise: Promise<CatalogCache> | null = null

export function parseCodexModelCatalog(stdout: string): Map<string, string[]> {
  const start = stdout.indexOf('{')
  const end = stdout.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('Codex model catalog was not JSON')
  const parsed = JSON.parse(stdout.slice(start, end + 1)) as CodexModelCatalog
  const models = new Map<string, string[]>()
  for (const model of parsed.models ?? []) {
    if (!model.slug || !Array.isArray(model.supported_reasoning_levels)) continue
    const options = model.supported_reasoning_levels
      .map(level => level.effort)
      .filter((effort): effort is string => typeof effort === 'string' && effort.length > 0)
    if (options.length > 0) models.set(model.slug, options)
  }
  return models
}

async function queryCatalog(executable: string, signal?: AbortSignal): Promise<Map<string, string[]>> {
  // Match the executor's handling of the npm shim on Windows.
  const shim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)
  const args = ['debug', 'models']
  const command = shim ? process.env.ComSpec || process.env.COMSPEC || 'cmd.exe' : executable
  const commandArgs = shim
    ? ['/d', '/s', '/c', `"${buildWindowsCmdShimCommandLine(executable, args)}"`]
    : args
  const result = await execFileAsync(command, commandArgs, {
    signal,
    timeout: 5_000,
    maxBuffer: CODEX_CATALOG_MAX_BUFFER,
    windowsHide: true,
    windowsVerbatimArguments: shim,
  })
  return parseCodexModelCatalog(result.stdout)
}

async function loadCatalog(): Promise<CatalogCache> {
  const now = Date.now()
  if (catalogCache && catalogCache.expiresAt > now) return catalogCache
  if (catalogPromise) return catalogPromise

  catalogPromise = (async () => {
    const configured = process.env.CODEX_PATH?.trim()
    const executable = configured || await which('codex')
    if (!executable) throw new Error('Codex executable was not found')
    const models = await queryCatalog(executable)
    const cache: CatalogCache = {
      expiresAt: Date.now() + CODEX_CATALOG_CACHE_TTL_MS,
      models,
    }
    catalogCache = cache
    return cache
  })().catch(() => ({
    expiresAt: Date.now() + CODEX_CATALOG_CACHE_TTL_MS,
    models: new Map<string, string[]>(),
  })).finally(() => {
    catalogPromise = null
  })

  return catalogPromise
}

export function getCodexFallbackReasoningEfforts(): string[] {
  return [...CODEX_FALLBACK_REASONING_EFFORTS]
}

export async function getCodexReasoningEffortOptions(model?: string): Promise<{
  options: string[]
  source: 'catalog' | 'fallback'
}> {
  const normalizedModel = model?.trim()
  if (!normalizedModel) return { options: getCodexFallbackReasoningEfforts(), source: 'fallback' }
  const catalog = await loadCatalog()
  const options = catalog.models.get(normalizedModel)?.filter(
    effort => normalizedModel !== 'gpt-6-luna' || effort !== 'ultra',
  )
  const extraOptions = CODEX_MODEL_EXTRA_REASONING_EFFORTS[normalizedModel]
  if (extraOptions) {
    return {
      options: [...new Set([...(options ?? getCodexFallbackReasoningEfforts()), ...extraOptions])],
      source: options ? 'catalog' : 'fallback',
    }
  }
  return options
    ? { options: [...options], source: 'catalog' }
    : { options: getCodexFallbackReasoningEfforts(), source: 'fallback' }
}

export function readCodexModel(provider: Pick<Provider, 'config' | 'settings'>): string | undefined {
  const configModel = provider.config.model
  if (typeof configModel === 'string' && configModel.trim()) return configModel.trim()
  if (!provider.settings?.trim()) return undefined
  try {
    const parsed = parseToml(provider.settings) as Record<string, unknown>
    return typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : undefined
  } catch {
    return undefined
  }
}

export function readCodexReasoningEffort(provider: Pick<Provider, 'settings'>): string | undefined {
  if (!provider.settings?.trim()) return undefined
  try {
    const parsed = parseToml(provider.settings) as Record<string, unknown>
    return typeof parsed.model_reasoning_effort === 'string'
      ? parsed.model_reasoning_effort
      : undefined
  } catch {
    return undefined
  }
}

// exec has no session/config handshake. Check the CLI that will run this turn,
// even if settings discovery cached a different installation or an older catalog.
export async function supportsCodexCliPersistent(model: string, signal: AbortSignal): Promise<boolean> {
  const executable = await which('codex', { timeoutMs: 3_000 })
  if (!executable) return false
  const models = await queryCatalog(executable, signal).catch(() => null)
  return models?.get(model)?.includes('persistent') ?? false
}

export async function validateCodexReasoningEffort(
  provider: Pick<Provider, 'agentType' | 'config' | 'settings'>,
): Promise<ProviderConfigDiagnostic[]> {
  if (provider.agentType !== AgentType.CODEX) return []
  const effort = readCodexReasoningEffort(provider)
  if (!effort) return []
  const model = readCodexModel(provider)
  const { options, source } = await getCodexReasoningEffortOptions(model)
  if (options.includes(effort)) return []
  return [{
    field: 'reasoningEffort',
    code: 'INVALID_ENUM',
    message: model
      ? `Reasoning effort '${effort}' is not supported by Codex model '${model}'${source === 'fallback' ? ' or the installed Codex runtime' : ''}`
      : `Reasoning effort '${effort}' requires a Codex model that advertises this level`,
  }]
}

export function resetCodexModelCatalogForTests(): void {
  catalogCache = null
  catalogPromise = null
}
