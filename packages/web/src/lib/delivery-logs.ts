import type { MessageDelivery } from '@agent-tower/shared'
import { type LogEntry, LogType } from '@agent-tower/shared/log-adapter'

/**
 * Delivery identity wins over timing/content; only missing user rows are projected.
 *
 * `notBefore`: the timestamp of the first loaded entry while older log pages
 * are not loaded yet. A delivery created before it is not projected, because
 * its user message may simply sit on a page that has not loaded.
 */
export function mergeDeliveryLogs(logs: LogEntry[], deliveries: MessageDelivery[], notBefore?: number): LogEntry[] {
  const known = new Set(logs.flatMap(log => log.deliveryId ? [log.deliveryId] : []))
  const missing = deliveries.filter(item => item.state !== 'CANCELLED' && !known.has(item.id)
    && !(notBefore !== undefined && Date.parse(item.createdAt) < notBefore))
    .map((item): LogEntry => ({ id: `user:${item.id}`, deliveryId: item.id, timestamp: Date.parse(item.createdAt), type: LogType.User, content: item.originalText, ...(item.origin === 'SYSTEM_EVENT' ? { origin: 'SYSTEM_EVENT' as const } : {}) }))
  if (!missing.length) return logs
  return [...logs, ...missing].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
}
