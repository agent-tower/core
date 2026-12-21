import type { ProviderWithAvailability } from '@/hooks/use-providers'
import { AgentType, type RedactedProvider } from '@agent-tower/shared'

/** Disabled configurations stay available for history, but are excluded from Provider choice lists. */
export function isProviderEnabled(item: Pick<ProviderWithAvailability, 'provider'>): boolean {
  return item.provider.enabled !== false
}

/** Keep the mode visible even when a narrow provider picker truncates the name. */
export function providerChoiceLabel(provider: RedactedProvider, compact = false): string {
  if (provider.agentType !== AgentType.CODEX || provider.simplified?.reasoningEffort !== 'persistent') return provider.name
  return compact ? `∞ ${provider.name}` : `∞ ${provider.name} · Persistent`
}
