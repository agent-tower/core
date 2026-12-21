import { mergeDeliveryLogs } from '@/lib/delivery-logs'
import { useQueryClient } from '@tanstack/react-query'
import { useOutgoingSubmissions } from '@/hooks/outgoing-submissions'
import { OutgoingSubmissionBubble } from './OutgoingSubmissionBubble'
import { createContext, useContext, useState, useMemo, useCallback, useImperativeHandle, forwardRef, memo, useRef, useEffect, useLayoutEffect } from 'react'
import { getTranslationTextBlocks, type MessageDelivery, type RuntimeBackgroundTask, type SessionWakeupDto } from '@agent-tower/shared'
import { indexSessionTranslations, sessionTranslationPresentation, useSessionTranslations } from '@/hooks/use-session-translations'
import { useTranslationReveals } from '@/hooks/translation-reveals'
import { useTranslationSettings } from '@/hooks/use-translation-settings'
import { useMessageDeliveries } from '@/hooks/use-message-deliveries'
import { useHistoricalDelivery } from '@/hooks/use-historical-delivery'
import { useRuntimeState } from '@/hooks/use-sessions'
import { prefetchLogEntryContents, useLogEntryContent } from '@/hooks/use-log-entry-content'
import { useCancelSessionWakeup, usePendingSessionWakeups } from '@/hooks/use-session-wakeups'
import { MessageDeliveryAttachments, MessageDeliveryFeedback } from './MessageDeliveryStatus'
import { TranslationComparison, TranslationReveal, TranslationStatus } from './TranslationComparison'
import { useVirtualizer, type VirtualItem } from '@tanstack/react-virtual'
import { shouldAdjustScrollPositionOnItemSizeChange } from './scrollAnchoring'
import type { OlderLogHistory } from '@/stores/conversation-window'
import { type LogEntry, LogType, type ToolStatus } from '@agent-tower/shared/log-adapter'
import { ChevronRight, ChevronDown, X } from 'lucide-react'
import { Streamdown } from 'streamdown'
import { Tooltip } from '@/components/ui/tooltip'
import { Notice } from '@/design-system'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import {
  createMessageStreamdownComponents,
  streamdownMermaidControls,
  type OpenPreviewUrlHandler,
  type OpenVisualizationHandler,
} from '@/lib/streamdown-components'
import { prepareMessageMarkdown } from '@/lib/message-intent'
import { messageLinkPlugins } from '@/lib/message-markdown-links'
import { useStreamdownMermaidPlugins } from '@/lib/streamdown-mermaid'
import 'streamdown/styles.css'

interface LogStreamProps {
  logs: LogEntry[]
  /** Actual transcript Session, never inferred from the task or UI turn key. */
  sessionId?: string
  /** Whether the latest agent turn is still producing output. Omit to keep legacy rendering. */
  isOutputActive?: boolean
  /** Precise end time for the latest turn observed in this client. */
  lastExitAt?: number | null
  /** Stops automatic bottom-following before the user expands historical output. */
  onUserToggleDetails?: () => void
  workingDir?: string
  onOpenWorkspaceFile?: (path: string, line?: number, column?: number) => void
  onOpenPreviewUrl?: OpenPreviewUrlHandler
  onOpenVisualization?: OpenVisualizationHandler
  downloadSessionId?: string
  /**
   * 外部滚动容器 ref。虚拟化需要知道视口，因此所有调用方都应传入
   * `useStickToBottom().scrollRef`。未传入时会向上查找最近的可滚动祖先。
   */
  scrollElementRef?: React.RefObject<HTMLElement | null>
  /**
   * History above a log window (`useNormalizedLogs` with the light view).
   * Scrolling within a viewport of the top loads the previous page, a row at
   * the top shows its state, and the row at the top of the viewport stays in
   * place when the page is prepended.
   */
  olderHistory?: OlderLogHistory
}

export interface LogStreamHandle {
  scrollToBottom: (behavior?: 'instant' | 'smooth') => void
}

// ============ Grouping Logic ============

type RenderItem =
  | { kind: 'single'; log: LogEntry; key: string }
  | { kind: 'execution-group'; logs: LogEntry[]; key: string }

interface ConversationTurn {
  key: string
  user?: LogEntry
  agentLogs: LogEntry[]
}

function getToolStatus(log: LogEntry): ToolStatus | undefined {
  if (log.tool?.status) return log.tool.status
  if (log.title?.endsWith('✓')) return 'success'
  if (log.title?.endsWith('✗')) return 'failed'
  if (log.title?.includes('待审批')) return 'pending_approval'
  return undefined
}

function isToolSuccess(log: LogEntry): boolean {
  return getToolStatus(log) === 'success'
}

function isToolFailure(log: LogEntry): boolean {
  const status = getToolStatus(log)
  return status === 'failed' || status === 'timed_out'
}

function isThinkingLog(log: LogEntry): boolean {
  if (log.textBlock?.semanticType === 'system_message') return false
  return log.title === 'Thinking' || log.content.startsWith('Thinking:')
}

function isExistingToolGroup(log: LogEntry): boolean {
  return log.type === LogType.Tool && Boolean(log.children?.length)
}

function isEmptyNonCursorLog(log: LogEntry): boolean {
  return log.type !== LogType.Cursor && !log.children?.length && log.content.trim() === ''
}

function shouldSkipProjectedLog(log: LogEntry): boolean {
  return Boolean(log.tokenUsage) || isEmptyNonCursorLog(log)
}

function requiresUserAction(log: LogEntry): boolean {
  const status = log.tool?.status
  return status === 'pending_approval' || status === 'denied'
}

function isMainlineLog(log: LogEntry): boolean {
  if (log.type === LogType.Cursor) return true
  if (log.type === LogType.User || log.type === LogType.Assistant) return true
  if (log.type === LogType.Error || log.type === LogType.Warning) return true
  if (log.type === LogType.Info && log.tokenUsage) return false
  return requiresUserAction(log)
}

function isExecutionDetailLog(log: LogEntry): boolean {
  if (isThinkingLog(log)) return true
  if (isExistingToolGroup(log)) return false
  if (log.type !== LogType.Tool && log.type !== LogType.Action) return false
  return !isMainlineLog(log)
}

function isToolDetailLog(log: LogEntry): boolean {
  return !isThinkingLog(log) && (log.type === LogType.Tool || log.type === LogType.Action)
}

/** Group consecutive non-mainline logs into execution-detail segments */
function groupExecutionDetails(logs: LogEntry[]): RenderItem[] {
  const visibleLogs = logs.filter((log) => !shouldSkipProjectedLog(log))
  const items: RenderItem[] = []
  let i = 0

  while (i < visibleLogs.length) {
    const log = visibleLogs[i]

    if (isExecutionDetailLog(log)) {
      const group: LogEntry[] = [log]
      let j = i + 1

      while (j < visibleLogs.length) {
        const next = visibleLogs[j]
        if (isExecutionDetailLog(next)) {
          group.push(next)
          j++
        } else {
          break
        }
      }

      if (group.some(isToolDetailLog)) {
        items.push({ kind: 'execution-group', logs: group, key: group[0].id })
      } else {
        group.forEach((item) => items.push({ kind: 'single', log: item, key: item.id }))
      }
      i = j
    } else {
      items.push({ kind: 'single', log, key: log.id })
      i++
    }
  }

  return items
}

function splitConversationTurns(logs: LogEntry[]): ConversationTurn[] {
  const turns: ConversationTurn[] = []
  let user: LogEntry | undefined
  let agentLogs: LogEntry[] = []

  const pushTurn = () => {
    if (!user && agentLogs.length === 0) return
    turns.push({
      key: user ? `turn-${user.id}` : `turn-${agentLogs[0]?.id ?? turns.length}`,
      user,
      agentLogs,
    })
  }

  for (const log of logs) {
    if (log.type === LogType.User) {
      pushTurn()
      user = log
      agentLogs = []
    } else {
      agentLogs.push(log)
    }
  }
  pushTurn()

  return turns
}

function findFinalResponseIndex(logs: LogEntry[]): number {
  let fallbackErrorIndex = -1

  for (let index = logs.length - 1; index >= 0; index -= 1) {
    const log = logs[index]
    if (!log.content.trim()) continue
    if (log.type === LogType.Assistant) return index
    if (fallbackErrorIndex === -1 && log.type === LogType.Error) {
      fallbackErrorIndex = index
    }
  }

  return fallbackErrorIndex
}

function formatDuration(startedAt?: number, endedAt?: number | null): string | null {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return null
  const durationMs = Math.max(0, (endedAt as number) - (startedAt as number))
  const totalSeconds = durationMs === 0 ? 0 : Math.max(1, Math.round(durationMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  if (hours > 0) return `${hours}h${minutes > 0 ? ` ${minutes}m` : ''}`
  if (minutes > 0) return `${minutes}m${seconds > 0 ? ` ${seconds}s` : ''}`
  return `${seconds}s`
}

interface TurnTiming {
  startedAt?: number
  latestLogAt?: number
}

function getTurnTiming(turn: ConversationTurn): TurnTiming {
  const persistedProcessingStartedAt = turn.agentLogs.reduce<number | undefined>((latest, log) => (
    Number.isFinite(log.cursorActivity?.processingStartedAt)
      ? log.cursorActivity?.processingStartedAt
      : latest
  ), undefined)
  const startedAt = turn.user?.timestamp
    ?? persistedProcessingStartedAt
    ?? turn.agentLogs.find((log) => Number.isFinite(log.timestamp))?.timestamp
  const latestLogAt = turn.agentLogs.reduce<number | undefined>((latest, log) => {
    if (!Number.isFinite(log.timestamp)) return latest
    return latest === undefined ? log.timestamp : Math.max(latest, log.timestamp as number)
  }, undefined)

  return { startedAt, latestLogAt }
}

// ============ Virtual row model ============

/**
 * Displayed duration for a "已处理" summary. `end === null` means the turn is
 * still producing output, so the caller substitutes a live clock value.
 */
interface DurationRange {
  start?: number
  end: number | null
}

interface TurnModel {
  key: string
  user: LogEntry | null
  running: boolean
  duration: DurationRange
  showSummary: boolean
  summaryCollapsible: boolean
  /** Rendered while the turn is still running (cannot be collapsed). */
  inlineItems: RenderItem[]
  /** Rendered only while the completed turn's detail group is expanded. */
  processedItems: RenderItem[]
  /** Always rendered after the summary. */
  finalItems: RenderItem[]
}

type VirtualRow =
  | { kind: 'older'; key: string }
  | { kind: 'user'; key: string; log: LogEntry }
  | {
      kind: 'summary'
      key: string
      turnKey: string
      duration: DurationRange
      collapsible: boolean
    }
  | { kind: 'item'; key: string; item: RenderItem; processed: boolean }

function buildTurnModel(
  turn: ConversationTurn,
  isLast: boolean,
  isOutputActive: boolean | undefined,
  lastExitAt: number | null | undefined,
): TurnModel {
  const running = isLast && isOutputActive === true
  const timing = getTurnTiming(turn)
  const end = running
    ? null
    : (isLast ? (lastExitAt ?? timing.latestLogAt ?? null) : (timing.latestLogAt ?? null))
  const duration: DurationRange = { start: timing.startedAt, end }

  if (running) {
    return {
      key: turn.key,
      user: turn.user ?? null,
      running: true,
      duration,
      showSummary: true,
      summaryCollapsible: false,
      inlineItems: groupExecutionDetails(turn.agentLogs),
      processedItems: [],
      finalItems: [],
    }
  }

  if (turn.agentLogs.length === 0) {
    return {
      key: turn.key,
      user: turn.user ?? null,
      running: false,
      duration,
      showSummary: false,
      summaryCollapsible: false,
      inlineItems: [],
      processedItems: [],
      finalItems: [],
    }
  }

  const finalResponseIndex = findFinalResponseIndex(turn.agentLogs)
  const processedLogs = finalResponseIndex >= 0
    ? turn.agentLogs.slice(0, finalResponseIndex)
    : turn.agentLogs
  const finalLogs = finalResponseIndex >= 0
    ? turn.agentLogs.slice(finalResponseIndex)
    : []
  const collapsible = processedLogs.some((log) => !shouldSkipProjectedLog(log))

  return {
    key: turn.key,
    user: turn.user ?? null,
    running: false,
    duration,
    showSummary: true,
    summaryCollapsible: collapsible,
    inlineItems: [],
    // Collapsed content is never mounted: that is what keeps long sessions at
    // O(viewport) instead of O(entries).
    processedItems: collapsible ? groupExecutionDetails(processedLogs) : [],
    finalItems: groupExecutionDetails(finalLogs),
  }
}

/**
 * Identity of an item row, stable across the `active → complete` transition.
 *
 * The same log is rendered as an inline row while its turn runs and as a final
 * (or expanded processed) row once the turn completes. Keeping the phase out of
 * the key means React reconciles the same DOM node and the virtualizer keeps the
 * measured height instead of treating the row as new — a phase-prefixed key
 * remounted the subtree (dropping local expand state) and reset its size to the
 * estimate, which shifted everything below it. `kind: 'item'` rows never
 * coexist for the same log: a turn renders either its inline items or its
 * processed/final items, and those two slices are disjoint.
 */
function itemRowKey(item: RenderItem): string {
  return `item:${item.key}`
}

function buildRows(models: TurnModel[], expandedTurns: ReadonlySet<string>): VirtualRow[] {
  const rows: VirtualRow[] = []
  for (const model of models) {
    if (model.user) {
      rows.push({ kind: 'user', key: `user:${model.user.id}`, log: model.user })
    }
    if (model.showSummary) {
      rows.push({
        kind: 'summary',
        key: `summary:${model.key}`,
        turnKey: model.key,
        duration: model.duration,
        collapsible: model.summaryCollapsible,
      })
    }
    if (model.running) {
      for (const item of model.inlineItems) {
        rows.push({ kind: 'item', key: itemRowKey(item), item, processed: false })
      }
      continue
    }
    if (expandedTurns.has(model.key)) {
      for (const item of model.processedItems) {
        rows.push({ kind: 'item', key: itemRowKey(item), item, processed: true })
      }
    }
    for (const item of model.finalItems) {
      rows.push({ kind: 'item', key: itemRowKey(item), item, processed: false })
    }
  }
  return rows
}

/** Fixed height of the "earlier messages" row, so its states never move the rows below it. */
const OLDER_HISTORY_ROW_HEIGHT = 32
const OLDER_HISTORY_ROW: VirtualRow = { kind: 'older', key: 'older-history' }

/** Estimated height for rows that have not been measured yet. */
function estimateRowHeight(row: VirtualRow | undefined): number {
  if (!row) return 40
  switch (row.kind) {
    case 'older':
      return OLDER_HISTORY_ROW_HEIGHT
    case 'user':
      return 72
    case 'summary':
      return 44
    default:
      return 32
  }
}

/**
 * The virtualizer's scroll bookkeeping: `scrollOffset` is public but is
 * normally only updated by scroll events; `scrollAdjustments` (compensations
 * not yet reported back by a scroll event) is private in its typings, and
 * ./scrollAnchoring reads it the same way.
 */
interface VirtualizerScrollState {
  scrollOffset: number | null
  scrollAdjustments: number
}

/**
 * Rows the reader sees at the top of the viewport, with where each started
 * and the scroll offset then. A prepend keeps the first of them that still
 * exists where it was (a later one when the first changed its key).
 */
interface ScrollAnchor {
  scrollTop: number
  rows: Array<{ key: string; start: number }>
}

const SCROLL_ANCHOR_CANDIDATES = 4

/**
 * The first log rows whose bottom is below the viewport top, in the
 * virtualizer's coordinates. Skips the "earlier messages" row, which stays
 * first when a page is prepended above the rows the reader was looking at.
 */
function findScrollAnchor(items: readonly VirtualItem[], rows: readonly VirtualRow[], scrollTop: number): ScrollAnchor | null {
  let low = 0
  let high = items.length - 1
  let first = items.length
  while (low <= high) {
    const middle = (low + high) >> 1
    if (items[middle].end > scrollTop) {
      first = middle
      high = middle - 1
    } else {
      low = middle + 1
    }
  }
  const candidates: ScrollAnchor['rows'] = []
  for (let index = first; index < items.length && candidates.length < SCROLL_ANCHOR_CANDIDATES; index += 1) {
    const row = rows[index]
    const item = items[index]
    if (!row || row.key !== item.key) break
    if (row.kind !== 'older') candidates.push({ key: row.key, start: item.start })
  }
  return candidates.length > 0 ? { scrollTop, rows: candidates } : null
}

/** Finds the nearest scrollable ancestor, used when no ref is supplied. */
function findScrollableAncestor(from: HTMLElement | null): HTMLElement | null {
  let node = from?.parentElement ?? null
  while (node) {
    const overflowY = window.getComputedStyle(node).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll') return node
    node = node.parentElement
  }
  return null
}

// ============ Components ============

const MarkdownMessage = memo(({
  content,
  className,
  workingDir,
  onOpenWorkspaceFile,
  onOpenPreviewUrl,
  onOpenVisualization,
  downloadSessionId,
  artifactMessageId,
}: {
  content: string
  className?: string
  workingDir?: string
  onOpenWorkspaceFile?: (path: string, line?: number, column?: number) => void
  onOpenPreviewUrl?: OpenPreviewUrlHandler
  onOpenVisualization?: OpenVisualizationHandler
  downloadSessionId?: string
  /** Log entry being rendered; files it shares keep this entry's version. */
  artifactMessageId?: string
}) => {
  const markdown = useMemo(
    () => onOpenVisualization || downloadSessionId ? prepareMessageMarkdown(content) : content,
    [content, downloadSessionId, onOpenVisualization],
  )
  const mermaidPlugins = useStreamdownMermaidPlugins(markdown)
  const rehypePlugins = useMemo(() => messageLinkPlugins(workingDir), [workingDir])
  const components = useMemo(
    () => createMessageStreamdownComponents({ workingDir, onOpenWorkspaceFile, onOpenPreviewUrl, onOpenVisualization, downloadSessionId, artifactMessageId }),
    [artifactMessageId, downloadSessionId, onOpenPreviewUrl, onOpenVisualization, onOpenWorkspaceFile, workingDir],
  )

  return (
    <Streamdown
      key={workingDir}
      rehypePlugins={rehypePlugins}
      className={cn('session-log-message-markdown', className)}
      components={components}
      plugins={mermaidPlugins}
      controls={mermaidPlugins ? streamdownMermaidControls : undefined}
    >
      {markdown}
    </Streamdown>
  )
})
MarkdownMessage.displayName = 'MarkdownMessage'

// 1. User Message — 右对齐聊天气泡
function HistoricalDelivery({ id }: { id: string }) {
  const { data } = useHistoricalDelivery(id)
  return data ? <MessageDeliveryFeedback delivery={data} /> : null
}
const DeliveryContext = createContext<ReadonlyMap<string, MessageDelivery>>(new Map())
const NO_BACKGROUND_TASKS: RuntimeBackgroundTask[] = []
/** Background work the live agent process is still waiting for; drives the thinking indicator label. */
const BackgroundWaitContext = createContext<RuntimeBackgroundTask[]>(NO_BACKGROUND_TASKS)
/** A wake-up Agent Tower delivered on the agent's own request: shown as a system event, not as the person's words. */
const SystemEventMessage = memo(({ content, compact }: { content: string; compact?: boolean }) => {
  const { t } = useI18n()
  const [isOpen, setIsOpen] = useState(false)
  const summary = useMemo(() => {
    const match = content.match(/<agent_tower_wakeup\s+kind="([^"]+)"(?:[^>]*service="([^"]*)")?/)
    if (match?.[1] === 'service_exit') return t('后台服务 {name} 已退出', { name: match[2] || '' })
    if (match?.[1] === 'timer') return t('定时唤醒已触发')
    if (match?.[1] === 'usage_limit') return t('额度已重置，继续执行')
    return t('系统唤醒')
  }, [content, t])
  return (
    <div className={compact ? 'mb-4 mt-2' : 'mb-8 mt-4'} data-system-event>
      <button
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        className="flex w-full items-center gap-2 rounded-lg border border-dashed border-border/70 bg-muted/40 px-3 py-2 text-left text-xs text-muted-foreground hover:text-foreground transition-colors"
      >
        <span className="shrink-0 rounded-sm bg-foreground/[0.08] px-1.5 py-0.5 font-medium">{t('系统唤醒')}</span>
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        <span className="flex size-4 shrink-0 items-center justify-center transition-transform duration-200" style={{ transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}>
          <ChevronRight size={14} strokeWidth={2} />
        </span>
      </button>
      {isOpen && (
        <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/30 px-3 py-2 text-xs text-muted-foreground">{content}</pre>
      )}
    </div>
  )
})
SystemEventMessage.displayName = 'SystemEventMessage'

function formatWakeupTime(iso: string): string {
  const at = new Date(iso)
  const sameDay = at.toDateString() === new Date().toDateString()
  return sameDay
    ? at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : at.toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/**
 * Wake-ups Agent Tower still owes this session. The agent may have ended its
 * run, but it is not done: the task stays in progress until these fire or are
 * cancelled here.
 */
function PendingWakeups({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  const { pending } = usePendingSessionWakeups(sessionId)
  const cancel = useCancelSessionWakeup(sessionId)
  if (pending.length === 0) return null
  const describe = (wakeup: SessionWakeupDto) => {
    if (wakeup.state === 'READY') return t('当前回合结束后唤醒')
    if (wakeup.kind === 'SERVICE_EXIT') return t('后台服务 {name} 退出后唤醒', { name: wakeup.serviceName ?? '' })
    if (wakeup.kind === 'USAGE_LIMIT' && wakeup.fireAt) return t('额度用尽，重置后于 {time} 唤醒', { time: formatWakeupTime(wakeup.fireAt) })
    return wakeup.fireAt ? t('{time} 定时唤醒', { time: formatWakeupTime(wakeup.fireAt) }) : t('定时唤醒')
  }
  return (
    <div className="mb-8 mt-4 rounded-lg border border-dashed border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-pending-wakeups>
      <Tooltip align="start" content={t('Agent 已安排唤醒，任务会保持进行中，直到唤醒触发或被取消')}>
        <span tabIndex={0} className="inline-flex cursor-help rounded-sm bg-foreground/[0.08] px-1.5 py-0.5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50">
          {t('等待唤醒 ({count})', { count: pending.length })}
        </span>
      </Tooltip>
      <ul className="mt-1.5 flex flex-col gap-1">
        {pending.map((wakeup) => (
          <li key={wakeup.id} className="flex min-w-0 items-center gap-2" data-wakeup-id={wakeup.id}>
            <span className="shrink-0 text-foreground/80">{describe(wakeup)}</span>
            {wakeup.reason && <span className="min-w-0 flex-1 truncate" title={wakeup.reason}>{wakeup.reason}</span>}
            <button
              type="button"
              className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-50"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate(wakeup.id)}
              aria-label={t('取消唤醒')}
            >
              <X size={12} strokeWidth={2} />
              {t('取消')}
            </button>
          </li>
        ))}
      </ul>
      {cancel.isError && <p className="mt-1 text-destructive">{t('取消唤醒失败，请重试')}</p>}
    </div>
  )
}

const UserMessage = memo(({ content, deliveryId, compact, workingDir, onOpenWorkspaceFile, onOpenPreviewUrl, origin }: { content: string; deliveryId?: string; compact?: boolean; workingDir?: string; onOpenWorkspaceFile?: (path: string, line?: number, column?: number) => void; onOpenPreviewUrl?: OpenPreviewUrlHandler; origin?: 'SYSTEM_EVENT' }) => {
  const delivery = useContext(DeliveryContext).get(deliveryId ?? '')
  if (origin === 'SYSTEM_EVENT') return <SystemEventMessage content={content} compact={compact} />
  return (
  <div className={compact ? 'flex justify-end mb-4 mt-2' : 'flex justify-end mb-8 mt-4'}>
    <div className="flex max-w-[85%] min-w-0 flex-col items-end">
      {/* ds-allow radius: 用户消息气泡，与 DS MessageBubble 同为 rounded-2xl */}
      <div className={`relative bg-foreground/[0.08] text-foreground rounded-2xl rounded-tr-sm max-w-full min-w-0 leading-relaxed ${
        compact ? 'px-3.5 py-2.5 text-[13px]' : 'px-5 py-3.5 text-sm'
      }`}>
        <MarkdownMessage content={content} workingDir={workingDir} onOpenWorkspaceFile={onOpenWorkspaceFile} onOpenPreviewUrl={onOpenPreviewUrl} />
        {delivery && <MessageDeliveryAttachments delivery={delivery} />}
      </div>
      {deliveryId && <div className="mt-1 max-w-full px-0.5" data-message-feedback>
        {delivery ? <MessageDeliveryFeedback delivery={delivery} /> : <HistoricalDelivery id={deliveryId} />}
      </div>}
    </div>
  </div>
)})
UserMessage.displayName = 'UserMessage'

// 2. Thinking — 沉浸式折叠区块，视觉降权但内容可达
const ThinkingBlock = memo(({ content, isOpenDefault = true }: { content: string; isOpenDefault?: boolean }) => {
  const [isOpen, setIsOpen] = useState(isOpenDefault)
  const contentRef = useRef<HTMLDivElement>(null)
  const [contentHeight, setContentHeight] = useState(0)

  useEffect(() => {
    if (contentRef.current) {
      setContentHeight(contentRef.current.scrollHeight)
    }
  }, [content, isOpen])

  // 截取前 80 字符作为摘要预览
  const preview = useMemo(() => {
    const trimmed = content.replace(/^Thinking:\s*/i, '').trim()
    const firstLine = trimmed.split('\n')[0] || ''
    return firstLine.length > 80 ? firstLine.slice(0, 80) + '…' : firstLine
  }, [content])

  return (
    <div className="my-1.5">
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="group flex items-center gap-1.5 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors select-none w-full text-left"
      >
        <span className="shrink-0 w-3.5 h-3.5 flex items-center justify-center transition-transform duration-200" style={{ transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}>
          <ChevronRight size={11} strokeWidth={2} />
        </span>
        <span className="font-medium">Thinking</span>
        {!isOpen && preview && (
          <span className="truncate text-muted-foreground ml-1 font-normal">{preview}</span>
        )}
      </button>

      <div
        className="overflow-hidden relative"
        style={{ maxHeight: isOpen ? contentHeight + 16 : 0 }}
      >
        <div ref={contentRef} className="pl-5 pt-1 pb-2 before:absolute before:left-[7px] before:top-1 before:bottom-2 before:w-px before:bg-border/60">
          <div className="text-xs text-muted-foreground leading-relaxed whitespace-pre-wrap min-w-0">
            {content.replace(/^Thinking:\s*/i, '').trim()}
          </div>
        </div>
      </div>
    </div>
  )
})
ThinkingBlock.displayName = 'ThinkingBlock'

function firstLine(value: string, maxLength = 140): string {
  return (value.split('\n')[0] || '').slice(0, maxLength)
}

function toolDisplayTitle(log: LogEntry): string {
  const title = log.title?.replace(/\s*[✓✗]$/, '').replace(/\s*\(待审批\)$/, '')
  if (log.tool?.kind) return log.tool.name || title || 'Tool'
  return firstLine(log.content, 140) || log.tool?.name || title || 'Tool'
}

const GENERIC_TOOL_LABELS = new Set(['bash', 'shell', 'read', 'write', 'edit', 'glob', 'grep'])

function toolActivityLabel(log: LogEntry): string {
  const title = toolDisplayTitle(log)
  const toolName = log.tool?.name?.trim().toLowerCase()
  if (!toolName || !GENERIC_TOOL_LABELS.has(toolName)) return title

  const input = log.content.match(/(?:^|\n)Input\n([\s\S]*?)(?:\n\nContent\n|$)/i)?.[1]?.trim()
  if (input) {
    try {
      const parsed = JSON.parse(input) as Record<string, unknown>
      if (typeof parsed.command === 'string') {
        const command = parsed.command.split(/\s*(?:&&|\|\||;)\s*/)[0]?.trim()
        if (command) return command.length > 72 ? `${command.slice(0, 72)}…` : command
      }
      if (typeof parsed.file_path === 'string') return parsed.file_path.split('/').pop() || parsed.file_path
      if (typeof parsed.pattern === 'string') return parsed.pattern
    } catch {
      // Some adapters stream a partial tool input. Keep the generic label then.
    }
  }
  return title
}

function activitySummary(logs: LogEntry[]): string[] {
  const labels = logs.flatMap((log) => {
    if (isThinkingLog(log)) {
      const preview = firstLine(log.content.replace(/^Thinking:\s*/i, '').trim(), 72)
      return preview ? [preview] : []
    }
    return isToolDetailLog(log) ? [toolActivityLabel(log)] : []
  })
  return labels.filter((label, index) => index === 0 || label !== labels[index - 1])
}

interface LogSession {
  sessionId: string
  /** Starts loading omitted tool outputs that are about to be shown. */
  prefetchOutputs: (entries: ReadonlyArray<{ id: string; length: number }>) => void
}

/**
 * Session of the rendered transcript, provided by `SessionLogStream`. Tool
 * outputs the light log view left out (`contentOmitted`) load through it.
 */
const LogSessionContext = createContext<LogSession | null>(null)

function ToolOutputText({ text }: { text: string }) {
  return (
    <code className="block p-2.5 text-xs font-mono text-muted-foreground leading-relaxed whitespace-pre-wrap break-all">
      {text}
    </code>
  )
}

/** A tool output the light log view shortened; the rest loads on first display. */
function OmittedToolOutput({ log, length, className }: { log: LogEntry; length: number; className: string }) {
  const { t } = useI18n()
  const session = useContext(LogSessionContext)
  const full = useLogEntryContent(session?.sessionId, log.id, length)
  return (
    <div className={className}>
      <ToolOutputText text={full.data ?? log.content} />
      {full.isLoading && (
        <div role="status" className="px-2.5 pb-2 text-xs text-muted-foreground">{t('Loading the full output…')}</div>
      )}
      {full.isError && (
        <div role="alert" className="px-2.5 pb-2 text-xs text-destructive">
          {t('Could not load the full output.')}{' '}
          <button type="button" className="underline" onClick={() => void full.refetch()}>{t('Retry')}</button>
        </div>
      )}
    </div>
  )
}

/** Expanded tool output. */
const ToolOutput = memo(({ log, className }: { log: LogEntry; className: string }) => (
  typeof log.contentOmitted === 'number'
    ? <OmittedToolOutput log={log} length={log.contentOmitted} className={className} />
    : <div className={className}><ToolOutputText text={log.content} /></div>
))
ToolOutput.displayName = 'ToolOutput'

// 3. Tool / Action — 内联文本样式，去除边框噪音
const ToolBlock = memo(({ title, content, type, log }: { title: string; content: string; type: LogType; log?: LogEntry }) => {
  const [isOpen, setIsOpen] = useState(false)
  const isAction = type === LogType.Action

  // Action: 极简内联文本
  if (isAction) {
    return (
      <div className="flex items-center gap-1.5 py-0.5 text-xs text-muted-foreground">
        <span className="shrink-0 w-1 h-1 rounded-full bg-muted-foreground/40" />
        <span>{content}</span>
      </div>
    )
  }

  // 从 title 中提取状态
  const isSuccess = title.endsWith('✓')
  const isFailed = title.endsWith('✗')
  const statusColor = isFailed ? 'text-destructive' : isSuccess ? 'text-success' : 'text-muted-foreground/70'

  // 提取首行摘要
  const firstLine = content?.split('\n')[0] || ''
  const summary = firstLine !== title ? firstLine : ''
  const hasOutput = Boolean(content) || typeof log?.contentOmitted === 'number'
  const outputClassName = 'ml-5 mt-0.5 mb-1.5 rounded-md bg-muted/50 border border-border/60 overflow-x-auto'

  return (
    <div className="my-2">
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="group flex items-center gap-1.5 py-1 text-xs w-full text-left transition-colors"
      >
        <span className={`shrink-0 w-3.5 h-3.5 flex items-center justify-center ${statusColor}`}>
          {isFailed ? (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          ) : isSuccess ? (
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 5.5l2 2 4-4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
          ) : (
            <span className="w-1 h-1 rounded-full bg-muted-foreground/40" />
          )}
        </span>
        <span className="font-medium text-muted-foreground shrink-0">{title.replace(/\s*[✓✗]$/, '')}</span>
        {summary && (
          <span className="truncate text-muted-foreground font-mono">{summary}</span>
        )}
        {hasOutput && (
          <span className="ml-auto shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground/70">
            {isOpen ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
          </span>
        )}
      </button>

      {isOpen && hasOutput && (log
        ? <ToolOutput log={log} className={outputClassName} />
        : <div className={outputClassName}><ToolOutputText text={content} /></div>)}
    </div>
  )
})
ToolBlock.displayName = 'ToolBlock'

/**
 * 工具调用计数徽标。
 * 数字像机械计数卡一样从下方拉入：旧卡向上退出、新卡从下方顶入，
 * 两张卡不透明且严格锁相（间距恒为一格），落位时轻微过冲再回落，最后数字亮一下。
 * 胶囊底色全程静止，不参与动画。
 *
 * 动画只在**数值真的变化**时播放：这个组件会因为父级重新挂载（展开/收起历史详情、
 * 虚拟列表回收）而重建，挂载时若照样播一遍，就变成"每次展开卡片数字都跳一下"。
 */
const ToolCountBadge = memo(({ count }: { count: number }) => {
  const [roll, setRoll] = useState<{ current: number; previous: number | null }>(() => ({
    current: count,
    previous: null,
  }))

  if (roll.current !== count) {
    // 渲染期派生状态：旧卡片留在窗口里向上退出，新卡片从下方拉入。
    setRoll({ current: count, previous: roll.current })
  }

  return (
    <span className="agent-tool-count inline-flex items-center justify-center px-1.5 rounded-full bg-muted text-muted-foreground text-[10px] font-medium leading-none tabular-nums">
      {/* 用 ch 锁定窗口宽度，位数变化时平滑加宽而不是瞬跳。ch 只是"一位数字有多宽"的近似值
          （tabular 数字实测比 ch 略宽），窗口因此会略窄于多位数字。这点溢出平时看不出来，
          但只要祖先带 overflow-wrap: anywhere / break-all（日志正文、房间消息里都有），
          溢出的计数就会折成两行，第二行被窗口裁在胶囊下沿，看着像"两位数字超出范围"。
          所以每张卡片都必须 nowrap 单行，并用 min-w-max 保证不窄于自身数字。 */}
      <span
        className="agent-tool-count__window"
        style={{ width: `${String(count).length}ch` }}
        aria-hidden="true"
      >
        {roll.previous !== null && (
          <span
            key={`out-${roll.previous}`}
            className="agent-tool-count__value agent-tool-count__value--out whitespace-nowrap min-w-max"
            onAnimationEnd={() => setRoll((state) => (state.previous === null ? state : { ...state, previous: null }))}
          >
            {roll.previous}
          </span>
        )}
        <span
          key={`in-${roll.current}`}
          className={cn(
            'agent-tool-count__value agent-tool-count__value--in whitespace-nowrap min-w-max',
            roll.previous !== null && 'agent-tool-count__value--rolling',
          )}
        >
          {roll.current}
        </span>
      </span>
      <span className="sr-only">{count}</span>
    </span>
  )
})
ToolCountBadge.displayName = 'ToolCountBadge'

// 3b. Tool Calls — 非主线事件折叠组
const ExecutionDetailsGroup = memo(({ logs, onBeforeToggle }: { logs: LogEntry[]; onBeforeToggle?: () => void }) => {
  const { t } = useI18n()
  const [isOpen, setIsOpen] = useState(false)
  const session = useContext(LogSessionContext)
  const toolLogs = logs.filter(isToolDetailLog)
  const summaries = activitySummary(logs)
  const detailCount = toolLogs.length

  return (
    <div className="my-2">
      <button
        type="button"
        onClick={() => {
          // 展开会改变内容高度；若此时日志正跟随底部，外层 stick-to-bottom 会把视口
          // 重新钉到底部，等于把刚点开的卡片往上顶一个展开高度。先放弃跟随。
          onBeforeToggle?.()
          if (!isOpen && session) {
            // Item outputs are one click away now; load the small ones in one request.
            session.prefetchOutputs(toolLogs.flatMap((log) => (
              typeof log.contentOmitted === 'number' ? [{ id: log.id, length: log.contentOmitted }] : []
            )))
          }
          setIsOpen(!isOpen)
        }}
        aria-expanded={isOpen}
        className="group flex items-center gap-1.5 py-1 text-xs w-full text-left transition-colors"
      >
        <span className="shrink-0 w-3.5 h-3.5 flex items-center justify-center transition-transform duration-200" style={{ transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}>
          <ChevronRight size={11} strokeWidth={2} className="text-muted-foreground/70" />
        </span>
        <span className="font-medium text-muted-foreground shrink-0">{t('工具调用')}</span>
        <span className="shrink-0 inline-flex items-center gap-1">
          <ToolCountBadge count={detailCount} />
        </span>
        {!isOpen && (
          <span className="truncate text-muted-foreground font-mono">
            {summaries.slice(-3).join(', ')}{summaries.length > 3 ? ' …' : ''}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="ml-5 mt-0.5 mb-1.5">
          {logs.map((log) => {
            if (isThinkingLog(log)) {
              return <ThinkingBlock key={log.id} content={log.content} isOpenDefault={false} />
            }
            return <ToolGroupItem key={log.id} log={log} title={toolDisplayTitle(log)} onBeforeToggle={onBeforeToggle} />
          })}
        </div>
      )}
    </div>
  )
})
ExecutionDetailsGroup.displayName = 'ExecutionDetailsGroup'

/** Single item inside a ToolGroup — expandable for full content */
const ToolGroupItem = memo(({ log, title, onBeforeToggle }: { log: LogEntry; title: string; onBeforeToggle?: () => void }) => {
  const [isDetailOpen, setIsDetailOpen] = useState(false)
  const hasDetailContent = typeof log.contentOmitted === 'number'
    || (Boolean(log.content.trim()) && log.content.trim() !== title.trim())

  const isSuccess = isToolSuccess(log)
  const isFailed = isToolFailure(log) || log.type === LogType.Error

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          if (!hasDetailContent) return
          // 同上：先放弃底部跟随，避免展开详情时视口被重新钉到底部。
          onBeforeToggle?.()
          setIsDetailOpen(!isDetailOpen)
        }}
        aria-expanded={hasDetailContent ? isDetailOpen : undefined}
        className={`group flex items-center gap-1.5 py-0.5 text-xs w-full text-left ${
          hasDetailContent ? 'cursor-pointer' : 'cursor-default'
        }`}
      >
        <span className="shrink-0 w-3.5 h-3.5 flex items-center justify-center">
          {isFailed ? (
            <svg width="8" height="8" viewBox="0 0 10 10" fill="none" className="text-destructive"><path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
          ) : isSuccess ? (
            <svg width="8" height="8" viewBox="0 0 10 10" fill="none" className="text-success"><path d="M2 5.5l2 2 4-4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
          ) : (
            <span className="w-1 h-1 rounded-full bg-muted-foreground/40" />
          )}
        </span>
        <span className="truncate text-muted-foreground font-mono">{title}</span>
        {hasDetailContent && (
          <span className="ml-auto shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground/70">
            {isDetailOpen ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
          </span>
        )}
      </button>
      {isDetailOpen && hasDetailContent && (
        <ToolOutput log={log} className="ml-5 mt-0.5 mb-1 rounded-md bg-muted/50 border border-border/60 overflow-x-auto" />
      )}
    </div>
  )
})
ToolGroupItem.displayName = 'ToolGroupItem'

// 4. Agent 主文本 — 纯文本无图标
const AgentText = memo(({ content, compact }: { content: string; compact?: boolean }) => (
  <div className={`text-foreground whitespace-pre-wrap min-w-0 ${compact ? 'text-[13px] leading-5' : 'text-sm leading-6'}`}>
    {content}
  </div>
))
AgentText.displayName = 'AgentText'

// 5. Translatable messages — assistant markdown and system plain text
const TranslationContext = createContext<{ sessionId: string; overlays: ReturnType<typeof indexSessionTranslations>; enabled: boolean; claimReveal: (version: string) => boolean } | null>(null)

const TranslatableMessage = memo(({ log, compact, plainText, workingDir, onOpenWorkspaceFile, onOpenPreviewUrl, onOpenVisualization, downloadSessionId }: { log: LogEntry; compact?: boolean; plainText?: boolean; workingDir?: string; onOpenWorkspaceFile?: (path: string, line?: number, column?: number) => void; onOpenPreviewUrl?: OpenPreviewUrlHandler; onOpenVisualization?: OpenVisualizationHandler; downloadSessionId?: string }) => {
  const context = useContext(TranslationContext)
  const presentation = context ? sessionTranslationPresentation(context.sessionId, log, context.overlays) : undefined
  const overlays = presentation?.overlays.filter(overlay => overlay.state !== 'NOT_REQUIRED') ?? []
  const displayed = presentation?.content ?? log.content
  const markdownProps = { workingDir, onOpenWorkspaceFile, onOpenPreviewUrl, onOpenVisualization, downloadSessionId, artifactMessageId: log.id }
  return <div className={`relative text-foreground min-w-0 ${overlays.length ? 'pr-8' : ''} ${compact ? 'text-[13px] leading-5' : 'text-sm leading-6'}`}>
    <TranslationReveal claim={context?.enabled ? context.claimReveal : undefined} version={presentation?.version ?? null} blocks={plainText ? undefined : '.session-log-message-markdown'}>
      {plainText ? <AgentText content={displayed} compact={compact} /> : <MarkdownMessage className="space-y-2" content={displayed} {...markdownProps} />}
    </TranslationReveal>
    {overlays.length > 0 && <div className="absolute bottom-0 right-0">
      <TranslationComparison key={`${log.id}:${log.textBlock?.sourceRevision}`} original={log.content}>
        {plainText ? <AgentText content={log.content} compact={compact} /> : <MarkdownMessage content={log.content} {...markdownProps} />}
        {overlays.map(overlay => <TranslationStatus key={overlay.sourceId} overlay={overlay} enabled={context?.enabled ?? false} />)}
      </TranslationComparison>
    </div>}
  </div>
})
TranslatableMessage.displayName = 'TranslatableMessage'

// 6. Error Message — 红色提示条
const ErrorMessage = memo(({ content }: { content: string }) => (
  <Notice tone="danger" className="my-2">
    <pre className="text-xs leading-relaxed whitespace-pre-wrap break-all min-w-0">{content}</pre>
  </Notice>
))
ErrorMessage.displayName = 'ErrorMessage'

// 6b. Warning Message — 非阻塞诊断，使用低强度黄色提示条
const WarningMessage = memo(({ content }: { content: string }) => (
  <Notice tone="warning" className="my-2">
    <pre className="text-xs leading-relaxed whitespace-pre-wrap break-all min-w-0">{content}</pre>
  </Notice>
))
WarningMessage.displayName = 'WarningMessage'

type Translate = (source: string, values?: Record<string, string | number | boolean | null | undefined>) => string

function formatActivityDuration(durationMs: number, t: Translate): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000))
  if (totalSeconds < 60) return t('{count} 秒', { count: totalSeconds })

  const totalMinutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (totalMinutes < 60) return t('{minutes} 分 {seconds} 秒', { minutes: totalMinutes, seconds })

  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return t('{hours} 小时 {minutes} 分', { hours, minutes })
}

const ThinkingIndicator = memo(({ activity }: { activity?: LogEntry['cursorActivity'] }) => {
  const { t } = useI18n()
  const [mountedAt] = useState(() => Date.now())
  const [now, setNow] = useState(mountedAt)
  const processingStartedAt = activity?.processingStartedAt ?? mountedAt

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const processingDuration = formatActivityDuration(now - processingStartedAt, t)
  const lastOutputDuration = activity?.lastOutputAt == null
    ? null
    : formatActivityDuration(now - activity.lastOutputAt, t)
  const backgroundTasks = useContext(BackgroundWaitContext)
  const label = backgroundTasks.length > 0
    ? t('等待后台任务 ({count})', { count: backgroundTasks.length })
    : t('正在思考')

  return (
    <Tooltip
      align="start"
      content={(
        <div className="flex min-w-max flex-col gap-0.5">
          <span>{t('已处理 {duration}', { duration: processingDuration })}</span>
          <span className="text-inverse-muted">
            {lastOutputDuration
              ? t('最后一次输出于 {duration}前', { duration: lastOutputDuration })
              : t('等待首次输出')}
          </span>
          {backgroundTasks.map((task) => (
            <span key={task.taskId} className="text-inverse-muted">
              {task.description || task.taskType || task.taskId}
            </span>
          ))}
        </div>
      )}
    >
      <span
        tabIndex={0}
        aria-label={label}
        className="inline-flex cursor-help select-none py-1 text-sm font-normal outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span className="agent-thinking-shimmer" aria-hidden="true">
          {Array.from(label).map((character, index) => (
            <span
              key={`${character}-${index}`}
              className="agent-thinking-char"
              style={{ animationDelay: `${index * 45}ms` }}
            >
              {character}
            </span>
          ))}
        </span>
      </span>
    </Tooltip>
  )
})
ThinkingIndicator.displayName = 'ThinkingIndicator'

// 7. Turn summary — "已处理 {duration}"，可折叠历史详情
const ProcessedGroupSummary = memo(({
  turnKey,
  duration,
  collapsible,
  isOpen,
  onToggle,
  onBeforeToggle,
}: {
  turnKey: string
  duration: string | null
  collapsible: boolean
  isOpen: boolean
  onToggle: (turnKey: string) => void
  onBeforeToggle?: () => void
}) => {
  const { t } = useI18n()
  const label = duration
    ? t('已处理 {duration}', { duration })
    : t('已处理')
  const summaryContent = (
    <>
      <span>{label}</span>
      {collapsible && (
        <span
          className="flex size-4 shrink-0 items-center justify-center transition-transform duration-200 motion-reduce:transition-none"
          style={{ transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}
        >
          <ChevronRight size={14} strokeWidth={2} />
        </span>
      )}
    </>
  )

  if (!collapsible) {
    return (
      <div className="mb-3 mt-1">
        <div
          role="status"
          className="flex w-full items-center gap-1.5 border-b border-border/60 py-2 text-sm leading-6 text-muted-foreground"
        >
          {summaryContent}
        </div>
      </div>
    )
  }

  return (
    <div className="mb-3 mt-1">
      <button
        type="button"
        data-at-group-header={turnKey}
        aria-expanded={isOpen}
        onClick={() => {
          onBeforeToggle?.()
          onToggle(turnKey)
        }}
        className="group flex w-full items-center gap-1.5 border-b border-border/60 py-2 text-left text-sm leading-6 text-muted-foreground transition-colors hover:text-foreground/80"
      >
        {summaryContent}
      </button>
    </div>
  )
})
ProcessedGroupSummary.displayName = 'ProcessedGroupSummary'

// 8. Earlier messages — state of the history above a log window
const OlderHistoryRow = memo(({ history }: { history: OlderLogHistory }) => {
  const { t } = useI18n()
  return (
    <div
      className="flex items-center justify-center gap-1 text-xs text-muted-foreground"
      style={{ height: OLDER_HISTORY_ROW_HEIGHT }}
      data-older-history
    >
      {history.isLoading ? (
        <span role="status">{t('Loading earlier messages…')}</span>
      ) : history.error ? (
        <span role="alert">
          {t("Couldn't load earlier messages.")}{' '}
          <button
            type="button"
            className="rounded underline outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={() => history.load()}
          >
            {t('Retry')}
          </button>
        </span>
      ) : (
        <button
          type="button"
          className="rounded px-2 py-0.5 outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={() => history.load()}
        >
          {t('Load earlier messages')}
        </button>
      )}
    </div>
  )
})
OlderHistoryRow.displayName = 'OlderHistoryRow'

// ============ RenderItem renderer ============

function renderItem(
  item: RenderItem,
  compact?: boolean,
  workingDir?: string,
  onOpenWorkspaceFile?: (path: string, line?: number, column?: number) => void,
  onOpenPreviewUrl?: OpenPreviewUrlHandler,
  onOpenVisualization?: OpenVisualizationHandler,
  downloadSessionId?: string,
  onBeforeToggle?: () => void,
): React.ReactNode {
  if (item.kind === 'execution-group') {
    return <ExecutionDetailsGroup logs={item.logs} onBeforeToggle={onBeforeToggle} />
  }

  const log = item.log

  if (log.type === LogType.Tool && log.children?.length) {
    return <ExecutionDetailsGroup logs={log.children} onBeforeToggle={onBeforeToggle} />
  }

  // 跳过空内容的条目，避免空 div 占据间距
  if (shouldSkipProjectedLog(log)) return null

  // 先识别 Thinking 类型（通过 title 或 content 前缀）
  if (isThinkingLog(log)) {
    return <ThinkingBlock content={log.content} isOpenDefault={true} />
  }

  switch (log.type) {
    case LogType.User:
      return <UserMessage content={log.content} deliveryId={log.deliveryId} compact={compact} workingDir={workingDir} onOpenWorkspaceFile={onOpenWorkspaceFile} onOpenPreviewUrl={onOpenPreviewUrl} />

    case LogType.Tool:
      return <ToolBlock type={log.type} title={log.title || 'Tool'} content={log.content} log={log} />

    case LogType.Action:
      return <ToolBlock type={log.type} title="Action" content={log.content} />

    case LogType.Assistant:
      return <TranslatableMessage log={log} compact={compact} workingDir={workingDir} onOpenWorkspaceFile={onOpenWorkspaceFile} onOpenPreviewUrl={onOpenPreviewUrl} onOpenVisualization={onOpenVisualization} downloadSessionId={downloadSessionId} />

    case LogType.Info:
      // 跳过 token_usage_info 条目的文本渲染（已由 TokenUsageIndicator 聚合展示）
      if (log.tokenUsage) return null
      if (log.textBlock?.semanticType === 'system_message') return <TranslatableMessage log={log} compact={compact} plainText />
      return <AgentText content={log.content} compact={compact} />

    case LogType.Error:
      return <ErrorMessage content={log.content} />

    case LogType.Warning:
      return <WarningMessage content={log.content} />

    case LogType.Cursor:
      return <ThinkingIndicator activity={log.cursorActivity} />

    default:
      return null
  }
}

// ============ Main Component ============

const OVERSCAN_ROWS = 8

const SessionLogStream = forwardRef<LogStreamHandle, LogStreamProps & { sessionId: string }>(function SessionLogStream(props, ref) {
  const translations = useSessionTranslations(props.sessionId, props.logs, props.isOutputActive === true)
  const settings = useTranslationSettings()
  const sources = useMemo(() => props.logs.flatMap(log => log.textBlock
    ? getTranslationTextBlocks(log.content, log.textBlock).map(block => ({ id: JSON.stringify([block.turnId, block.blockId]), revision: block.sourceRevision, streaming: log.textBlock!.state === 'OPEN' })) : []), [props.logs])
  const overlayIndex = useMemo(() => indexSessionTranslations(translations.overlays), [translations.overlays])
  const claimReveal = useTranslationReveals(props.sessionId,
    sources,
    translations.overlays.map(row => ({ id: JSON.stringify([row.turnId, row.blockId]), version: `${row.sourceId}:${row.sourceRevision}`, state: row.state })), props.logs.some(log => log.type !== LogType.Cursor))
  const context = useMemo(() => ({ sessionId: props.sessionId, overlays: overlayIndex,
    claimReveal, enabled: !settings.isError && settings.data?.enabled === true }), [props.sessionId, settings.data?.enabled, settings.isError, overlayIndex, claimReveal])
  const pending = useMessageDeliveries(props.sessionId)
  const sent = useMessageDeliveries(props.sessionId, 'sent')
  const deliveries = useMemo(() => new Map([...pending.data?.pages.flatMap(p => p.items) ?? [], ...sent.data?.pages.flatMap(p => p.items) ?? []].sort((a, b) => a.revision - b.revision).map(item => [item.id, item])), [pending.data, sent.data])
  const acknowledged = useMemo(() => [...deliveries.values()].map(item => item.clientSubmissionId), [deliveries])
  const outgoing = useOutgoingSubmissions(props.sessionId, acknowledged)
  // While older pages are not loaded, a delivery older than the first loaded
  // entry may have its user message on one of them; it is not projected.
  const deliveriesNotBefore = props.olderHistory?.hasOlder ? props.olderHistory.firstLoadedAt : undefined
  const logs = useMemo(
    () => mergeDeliveryLogs(props.logs, [...deliveries.values()], deliveriesNotBefore),
    [props.logs, deliveries, deliveriesNotBefore],
  )
  const runtime = useRuntimeState(props.sessionId)
  const backgroundTasks = runtime.data?.backgroundTasks?.length ? runtime.data.backgroundTasks : NO_BACKGROUND_TASKS
  const queryClient = useQueryClient()
  const logSession = useMemo<LogSession>(() => ({
    sessionId: props.sessionId,
    prefetchOutputs: (entries) => prefetchLogEntryContents(queryClient, props.sessionId, entries),
  }), [queryClient, props.sessionId])
  return <LogSessionContext.Provider value={logSession}><TranslationContext.Provider value={context}><DeliveryContext.Provider value={deliveries}><BackgroundWaitContext.Provider value={backgroundTasks}>
    <LogStreamView {...props} logs={logs} ref={ref} />
    {outgoing.filter(item => ![...deliveries.values()].some(delivery => delivery.clientSubmissionId === item.id)).map(item => <OutgoingSubmissionBubble key={item.id} item={item} />)}
    <PendingWakeups sessionId={props.sessionId} />
    {pending.hasNextPage && <button type="button" className="text-xs underline" onClick={() => void pending.fetchNextPage()}>Load more</button>}
  </BackgroundWaitContext.Provider></DeliveryContext.Provider></TranslationContext.Provider></LogSessionContext.Provider>
})

export const LogStream = forwardRef<LogStreamHandle, LogStreamProps>(function LogStream(props, ref) {
  return props.sessionId ? <SessionLogStream key={props.sessionId} {...props} sessionId={props.sessionId} ref={ref} /> : <LogStreamView {...props} ref={ref} />
})

const LogStreamView = forwardRef<LogStreamHandle, LogStreamProps>(
  function LogStream({ logs, isOutputActive, lastExitAt, onUserToggleDetails, scrollElementRef, workingDir, onOpenWorkspaceFile, onOpenPreviewUrl, onOpenVisualization, downloadSessionId, olderHistory }, ref) {
    const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null)
    const [scrollResolved, setScrollResolved] = useState(false)
    const [viewportHeight, setViewportHeight] = useState(0)
    const [expandedTurns, setExpandedTurns] = useState<ReadonlySet<string>>(() => new Set<string>())
    const [liveNow, setLiveNow] = useState(() => Date.now())
    useEffect(() => {
      if (!isOutputActive) return
      const updateNow = () => setLiveNow(Date.now())
      const initialTimer = window.setTimeout(updateNow, 0)
      const interval = window.setInterval(updateNow, 1000)
      return () => {
        window.clearTimeout(initialTimer)
        window.clearInterval(interval)
      }
    }, [isOutputActive])

    /**
     * The scroll container is owned by the parent (AgentSessionPanel) and its
     * ref is attached after this component's effects, so resolve it from the
     * prop first and fall back to the nearest scrollable ancestor through our
     * own ref callback. Ref callbacks run in the commit phase, i.e. before the
     * browser paints, so the first painted pass is already virtualized instead
     * of rendering every row once.
     */
    const rootRef = useRef<HTMLDivElement | null>(null)
    const attachRoot = useCallback((node: HTMLDivElement | null) => {
      rootRef.current = node
      if (!node) return
      const resolved = scrollElementRef?.current ?? findScrollableAncestor(node)
      setScrollElement((previous) => (previous === resolved ? previous : resolved))
      // Ref callbacks run in the commit phase, so seeding the viewport height
      // here keeps the first painted pass virtualized when the panel is visible.
      setViewportHeight(resolved?.clientHeight ?? 0)
      setScrollResolved(true)
    }, [scrollElementRef])

    /**
     * `clientHeight === 0` means the viewport cannot be measured (hidden panel,
     * happy-dom). Re-measure when the scroll container changes size so the
     * un-virtualized fallback stays temporary: a panel hidden through CSS keeps
     * this component mounted, so without an observation there is no state update
     * that could bring it back to the virtualized path once it is visible again.
     */
    useEffect(() => {
      if (!scrollElement) return
      const update = () => setViewportHeight(scrollElement.clientHeight)
      update()
      if (typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(update)
      observer.observe(scrollElement)
      return () => observer.disconnect()
    }, [scrollElement])

    const toggleTurn = useCallback((turnKey: string) => {
      setExpandedTurns((previous) => {
        const next = new Set(previous)
        if (next.has(turnKey)) next.delete(turnKey)
        else next.add(turnKey)
        return next
      })
    }, [])

    const turnModels = useMemo(() => {
      if (isOutputActive === undefined) return null
      const turns = splitConversationTurns(logs)
      const lastIndex = turns.length - 1
      return turns.map((turn, index) => (
        buildTurnModel(turn, index === lastIndex, isOutputActive, lastExitAt)
      ))
    }, [logs, isOutputActive, lastExitAt])

    // Legacy callers that omit `isOutputActive` keep the flat, ungrouped view.
    const legacyItems = useMemo(
      () => (isOutputActive === undefined ? groupExecutionDetails(logs) : null),
      [isOutputActive, logs],
    )

    const showOlderRow = olderHistory?.hasOlder === true
    const rows = useMemo(() => {
      const logRows = legacyItems
        ? legacyItems.map((item): VirtualRow => (
          { kind: 'item', key: `legacy:${item.key}`, item, processed: false }
        ))
        : buildRows(turnModels ?? [], expandedTurns)
      return showOlderRow ? [OLDER_HISTORY_ROW, ...logRows] : logRows
    }, [expandedTurns, legacyItems, showOlderRow, turnModels])

    const virtualizer = useVirtualizer({
      count: rows.length,
      getScrollElement: () => scrollElement,
      estimateSize: (index) => estimateRowHeight(rows[index]),
      getItemKey: (index) => rows[index]?.key ?? index,
      overscan: OVERSCAN_ROWS,
      // Fractional heights keep the scroll anchor stable; the default uses
      // integer `offsetHeight`, which drifts over hundreds of rows.
      measureElement: (element) => element.getBoundingClientRect().height,
    })
    // Rows above the row kept in place by the last prepend (see below): until
    // the reader acts or rows above that one change, any size change of theirs
    // is compensated, also for a row that reaches into the viewport, so the
    // reader does not move while the new rows are drawn and measured. No timer:
    // drawing a page of long messages can block the main thread for seconds,
    // and measurements that arrive after that must not move the reader either.
    const prependPinRef = useRef<{ key: string; index: number } | null>(null)
    // Instance hook, not an option: the policy lives in ./scrollAnchoring.
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
      const pin = prependPinRef.current
      if (pin && instance.measurementsCache[pin.index]?.key === pin.key) {
        if (item.index < pin.index) return true
      }
      return shouldAdjustScrollPositionOnItemSizeChange(item, delta, instance)
    }

    // `clientHeight === 0` means the viewport cannot be measured (hidden panel,
    // happy-dom). Fall back to the un-virtualized rendering instead of an empty
    // list; real browsers with a visible panel always take the fast path.
    const canVirtualize = scrollElement !== null && viewportHeight > 0

    // ---- Older pages of a log window ----
    const rowsRef = useRef(rows)
    rowsRef.current = rows
    const olderHistoryRef = useRef(olderHistory)
    olderHistoryRef.current = olderHistory
    const anchorRef = useRef<ScrollAnchor | null>(null)

    const captureAnchor = useCallback(() => {
      anchorRef.current = canVirtualize && scrollElement
        ? findScrollAnchor(virtualizer.measurementsCache, rowsRef.current, scrollElement.scrollTop)
        : null
    }, [canVirtualize, scrollElement, virtualizer])

    // Scrolling within one viewport of the log's top loads the previous page,
    // once the reader has scrolled, touched or used a key here. Scroll events
    // also come from the view landing at the bottom when a task opens, from
    // rows being measured and from prepends; before the reader acts they never
    // load, so opening a task downloads the tail alone. After a failure only
    // the retry button loads again.
    const readerActedRef = useRef(false)
    useEffect(() => {
      if (!scrollElement) return
      const handleScroll = () => {
        captureAnchor()
        const history = olderHistoryRef.current
        const root = rootRef.current
        if (!readerActedRef.current || !history?.hasOlder || history.isLoading || history.error || !root) return
        const scrolledPastTop = scrollElement.getBoundingClientRect().top - root.getBoundingClientRect().top
        if (scrolledPastTop < scrollElement.clientHeight) history.load()
      }
      // The reader taking over also ends the pin of the last prepend.
      const handleReaderInput = () => {
        readerActedRef.current = true
        prependPinRef.current = null
      }
      scrollElement.addEventListener('scroll', handleScroll, { passive: true })
      scrollElement.addEventListener('wheel', handleReaderInput, { passive: true })
      scrollElement.addEventListener('touchstart', handleReaderInput, { passive: true })
      scrollElement.addEventListener('pointerdown', handleReaderInput, { passive: true })
      window.addEventListener('keydown', handleReaderInput)
      return () => {
        scrollElement.removeEventListener('scroll', handleScroll)
        scrollElement.removeEventListener('wheel', handleReaderInput)
        scrollElement.removeEventListener('touchstart', handleReaderInput)
        scrollElement.removeEventListener('pointerdown', handleReaderInput)
        window.removeEventListener('keydown', handleReaderInput)
      }
    }, [captureAnchor, scrollElement])

    // A prepended page (the window's offset went down) keeps the row that was
    // at the top of the viewport where it was. The virtualizer gets the new
    // scroll offset in this render, before it picks the rows to draw, so the
    // rows on screen stay mounted (their local state, such as an expanded tool
    // output, survives) and the first painted frame is already in place. The
    // DOM follows in the layout effect below. The new rows start at their
    // estimated heights and are compensated when measured (the pin above).
    // Repeating this in a second render pass (StrictMode) sets the same values.
    const windowOffset = olderHistory?.offset
    const previousWindowOffsetRef = useRef(windowOffset)
    const restoreScrollRef = useRef(false)
    const previousWindowOffset = previousWindowOffsetRef.current
    if (
      windowOffset !== undefined
      && previousWindowOffset !== undefined
      && windowOffset < previousWindowOffset
      && canVirtualize
      && scrollElement
      && anchorRef.current
    ) {
      const anchor = anchorRef.current
      const indexByKey = new Map(rows.map((row, index) => [row.key, index]))
      const kept = anchor.rows.find((candidate) => indexByKey.has(candidate.key))
      // Brings the virtualizer's measurements up to this render's rows.
      virtualizer.getTotalSize()
      const index = kept ? indexByKey.get(kept.key) ?? -1 : -1
      const item = index >= 0 ? virtualizer.measurementsCache[index] : undefined
      if (kept && item) {
        const coordinates = virtualizer as unknown as VirtualizerScrollState
        coordinates.scrollOffset = Math.max(0, item.start - (kept.start - anchor.scrollTop))
        coordinates.scrollAdjustments = 0
        prependPinRef.current = { key: kept.key, index }
        restoreScrollRef.current = true
      }
    }

    useLayoutEffect(() => {
      previousWindowOffsetRef.current = windowOffset
      if (!restoreScrollRef.current) return
      restoreScrollRef.current = false
      if (!scrollElement) return
      // Rows measured while this commit mounted them may already have moved
      // the element (`scrollAdjustments`); this lands on the same position.
      const coordinates = virtualizer as unknown as VirtualizerScrollState
      scrollElement.scrollTop = (coordinates.scrollOffset ?? 0) + coordinates.scrollAdjustments
      // The virtualizer learns positions from scroll events, and its debounced
      // "scroll ended" callback reports the last position an event showed it.
      // The browser fires the event for this write only on the next frame; if
      // that callback ran first, it would move the list back to the position
      // from before the prepend. Reporting the write before any timer can run
      // closes that gap (the browser's own event later repeats the same value).
      const element = scrollElement
      queueMicrotask(() => element.dispatchEvent(new Event('scroll')))
    })

    // Track the anchor after every commit; scrolling updates it too.
    useLayoutEffect(() => {
      captureAnchor()
    })

    // 暴露 scrollToBottom 给父组件（仅在传入 scrollElementRef 时有效）
    useImperativeHandle(ref, () => ({
      scrollToBottom: (behavior: 'instant' | 'smooth' = 'instant') => {
        const element = scrollElementRef?.current
        if (!element) return
        if (canVirtualize && rows.length > 0) {
          virtualizer.scrollToIndex(rows.length - 1, { align: 'end' })
        }
        element.scrollTo({
          top: element.scrollHeight,
          behavior: behavior as ScrollBehavior,
        })
        if (behavior !== 'instant') return
        // Rows below the fold may still be on their estimated size when
        // `scrollHeight` is read, so re-pin over the next few frames.
        let frames = 0
        const correct = () => {
          const node = scrollElementRef?.current
          if (!node) return
          if (node.scrollHeight - node.scrollTop - node.clientHeight <= 1) return
          node.scrollTop = node.scrollHeight
          if (++frames < 5) requestAnimationFrame(correct)
        }
        requestAnimationFrame(correct)
      },
    }), [canVirtualize, rows.length, scrollElementRef, virtualizer])

    const durationFor = useCallback((duration: DurationRange): string | null => {
      const end = duration.end === null ? liveNow : duration.end
      return formatDuration(duration.start, end)
    }, [liveNow])

    const renderRow = useCallback((row: VirtualRow): React.ReactNode => {
      switch (row.kind) {
        case 'older':
          return olderHistory ? <OlderHistoryRow history={olderHistory} /> : null
        case 'user':
          return (
            <UserMessage
              content={row.log.content}
              deliveryId={row.log.deliveryId}
              origin={row.log.origin}
              workingDir={workingDir}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
              onOpenPreviewUrl={onOpenPreviewUrl}
            />
          )
        case 'summary':
          return (
            <ProcessedGroupSummary
              turnKey={row.turnKey}
              duration={durationFor(row.duration)}
              collapsible={row.collapsible}
              isOpen={expandedTurns.has(row.turnKey)}
              onToggle={toggleTurn}
              onBeforeToggle={onUserToggleDetails}
            />
          )
        case 'item':
          return renderItem(row.item, false, workingDir, onOpenWorkspaceFile, onOpenPreviewUrl, onOpenVisualization, downloadSessionId, onUserToggleDetails)
        default:
          return null
      }
    }, [
      downloadSessionId,
      durationFor,
      expandedTurns,
      olderHistory,
      onOpenPreviewUrl,
      onOpenVisualization,
      onOpenWorkspaceFile,
      onUserToggleDetails,
      toggleTurn,
      workingDir,
    ])

    const virtualItems = virtualizer.getVirtualItems()

    if (!scrollResolved) {
      // `attachRoot` resolves the scroll container during the commit phase,
      // before the browser paints, so this pass is never visible; it only
      // avoids rendering every row once on first mount.
      return <div ref={attachRoot} className="w-full mx-auto pb-4 min-w-0" style={{ overflowWrap: 'anywhere' }} />
    }

    return (
      <div ref={attachRoot} className="w-full mx-auto pb-4 min-w-0" style={{ overflowWrap: 'anywhere' }}>
        {/*
          The two branches render the same `row.key`s, so `key` here is
          load-bearing: without it React reconciles the virtual rows into the
          fallback rows and reuses the same DOM nodes. Those nodes keep their
          per-row ResizeObserver inside react-virtual but lose `data-index`, so
          the observer's callback warns ("Missing attribute name
          'data-index={index}' on measured element.") and returns early,
          dropping the measurement. Distinct branch keys force a teardown
          instead; the row keys themselves stay untouched, so the virtualizer's
          item size cache (keyed by row key) still survives the switch.
        */}
        {canVirtualize ? (
          <div
            key="virtualized"
            // Rows are placed with `top`, and prepends are anchored by hand;
            // keep the browser's own scroll anchoring out of it.
            style={{ height: virtualizer.getTotalSize(), width: '100%', position: 'relative', overflowAnchor: 'none' }}
          >
            {virtualItems.map((virtualItem) => {
              const row = rows[virtualItem.index]
              if (!row) return null
              return (
                <div
                  key={row.key}
                  data-index={virtualItem.index}
                  data-at-row={row.key}
                  {...(row.kind === 'item' && row.processed ? { 'data-processed-content': '' } : {})}
                  ref={virtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    // Keep the row out of the containing-block chain for
                    // Mermaid's fixed fullscreen overlay. A transform here
                    // would make the virtual row the containing block and
                    // constrain the overlay to the session output row.
                    top: virtualItem.start,
                    left: 0,
                    width: '100%',
                  }}
                >
                  {renderRow(row)}
                </div>
              )
            })}
          </div>
        ) : (
          <div key="static">
            {rows.map((row) => (
              <div
                key={row.key}
                data-at-row={row.key}
                {...(row.kind === 'item' && row.processed ? { 'data-processed-content': '' } : {})}
              >
                {renderRow(row)}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  },
)
