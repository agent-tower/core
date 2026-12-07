import { getApiBaseUrl } from '@/lib/api-base-url'
import { isAgentImagePath, normalizeAgentDownloadPath, parseAgentDownloadDirective } from '@agent-tower/shared'

/**
 * Message URLs that stand for an intent rather than a real address. No `_`,
 * `*` or `~`: Streamdown's incomplete-markdown repair counts those markers
 * anywhere in the text, so an odd number of `__` made it append a stray `__`
 * to the end of the message.
 */
export const MESSAGE_INTENT_PATH_PREFIX = '/agent-tower-intent/'
const CODEX_INLINE_VIS_PATH = `${MESSAGE_INTENT_PATH_PREFIX}codex-inline-vis`
const AGENT_DOWNLOAD_PATH = `${MESSAGE_INTENT_PATH_PREFIX}agent-download`
const AGENT_IMAGE_PATH = `${MESSAGE_INTENT_PATH_PREFIX}agent-image`
const CODEX_INLINE_VIS_DIRECTIVE = /^[ \t]{0,3}::codex-inline-vis\{file="([^"\r\n]+)"\}[ \t]*$/
const CODEX_INLINE_VIS_FILE = /^[a-z0-9][a-z0-9-]*\.html$/
const FENCE_START = /^[ \t]{0,3}(`{3,}|~{3,})/

export type MessageIntent =
  | { type: 'codex-inline-visualization'; file: string }
  | { type: 'agent-download'; file: string }
  | { type: 'agent-image'; file: string }

function isFenceClose(line: string, marker: string): boolean {
  const escaped = marker[0] === '`' ? '`' : '~'
  return new RegExp(`^[ \\t]{0,3}${escaped}{${marker.length},}[ \\t]*$`).test(line)
}

/**
 * Query value that is inert in markdown: no bare parentheses (they end a link
 * destination) and no emphasis markers. The renderer draws its own label for
 * intents, so the generated links and images carry no text at all.
 */
function intentFileParam(file: string): string {
  return encodeURIComponent(file).replace(/[()_*~!']/g, (character) => (
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  ))
}

export function agentImageIntentUrl(file: string): string {
  return `${AGENT_IMAGE_PATH}?file=${intentFileParam(file)}`
}

/**
 * Turns Agent Tower directives into markdown the message renderer understands.
 * Image downloads become images. Neighbouring image directives, even when blank
 * lines separate them, share one paragraph so they lay out as a gallery.
 */
export function prepareMessageMarkdown(content: string): string {
  const output: string[] = []
  let fenceMarker: string | null = null
  let inImageRun = false
  let pendingBlankLines: string[] = []

  const endImageRun = (nextLine: string) => {
    if (!inImageRun) return
    inImageRun = false
    // Keep the gallery a paragraph of its own.
    if (pendingBlankLines.length === 0 && nextLine.trim()) output.push('')
  }
  const flushBlankLines = () => {
    output.push(...pendingBlankLines)
    pendingBlankLines = []
  }

  for (const line of content.split(/\r?\n/)) {
    if (fenceMarker) {
      if (isFenceClose(line, fenceMarker)) fenceMarker = null
      output.push(line)
      continue
    }

    if (inImageRun && !line.trim()) {
      pendingBlankLines.push(line)
      continue
    }

    const fence = line.match(FENCE_START)
    if (fence) {
      endImageRun(line)
      flushBlankLines()
      fenceMarker = fence[1]
      output.push(line)
      continue
    }

    const directive = line.match(CODEX_INLINE_VIS_DIRECTIVE)
    if (directive && CODEX_INLINE_VIS_FILE.test(directive[1])) {
      endImageRun(line)
      flushBlankLines()
      output.push(`[](${CODEX_INLINE_VIS_PATH}?file=${intentFileParam(directive[1])})`)
      continue
    }

    const downloadFile = parseAgentDownloadDirective(line)
    if (downloadFile && isAgentImagePath(downloadFile)) {
      if (inImageRun) {
        pendingBlankLines = []
      } else if (output.length > 0 && output[output.length - 1].trim()) {
        output.push('')
      }
      inImageRun = true
      output.push(`![](${agentImageIntentUrl(downloadFile)})`)
      continue
    }

    endImageRun(line)
    flushBlankLines()
    if (!downloadFile) {
      output.push(line)
      continue
    }
    output.push(`[](${AGENT_DOWNLOAD_PATH}?file=${intentFileParam(downloadFile)})`)
  }

  flushBlankLines()
  return output.join('\n')
}

export function resolveMessageIntent(href: string): MessageIntent | null {
  try {
    const url = new URL(href, 'http://agent-tower.local')
    const file = url.searchParams.get('file')
    if (!file) return null
    if (url.pathname === CODEX_INLINE_VIS_PATH && CODEX_INLINE_VIS_FILE.test(file)) {
      return { type: 'codex-inline-visualization', file }
    }
    if (url.pathname === AGENT_DOWNLOAD_PATH) {
      const normalized = normalizeAgentDownloadPath(file)
      return normalized ? { type: 'agent-download', file: normalized } : null
    }
    if (url.pathname === AGENT_IMAGE_PATH) {
      const normalized = normalizeAgentDownloadPath(file)
      return normalized && isAgentImagePath(normalized) ? { type: 'agent-image', file: normalized } : null
    }
    return null
  } catch {
    return null
  }
}

export function agentVisualizationUrl(sessionId: string, file: string): string {
  return `${getApiBaseUrl()}/sessions/${encodeURIComponent(sessionId)}/visualizations/${encodeURIComponent(file)}`
}

function artifactUrl(action: 'download' | 'view', sessionId: string, file: string, messageId?: string): string {
  const params = new URLSearchParams({ path: file })
  // The message keeps the version of the file it first showed.
  if (messageId) params.set('message', messageId)
  return `${getApiBaseUrl()}/sessions/${encodeURIComponent(sessionId)}/artifacts/${action}?${params.toString()}`
}

export function agentArtifactDownloadUrl(sessionId: string, file: string, messageId?: string): string {
  return artifactUrl('download', sessionId, file, messageId)
}

export function agentArtifactViewUrl(sessionId: string, file: string, messageId?: string): string {
  return artifactUrl('view', sessionId, file, messageId)
}
