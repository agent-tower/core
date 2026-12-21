import type { TextBlockLifecycle } from './translation.js';
import type { TodoItem } from './types.js';
/**
 * NormalizedEntry → LogEntry 类型映射
 * 将后端标准化日志转换为前端 UI 组件可用的格式
 */

// ============ UI 层日志类型 (来自 design/agent-tower/types.ts) ============

export enum LogType {
  Action = 'Action',     // ◆ Agent Action
  Assistant = 'Assistant', // ◆ Assistant Message (markdown)
  Info = 'Info',         // ◇ Agent Explanation/Thinking
  Tool = 'Tool',         // ▶ Tool Call
  User = 'User',         // User Message
  Cursor = 'Cursor',     // █ Output Cursor
  Error = 'Error',       // ✗ Error Message
  Warning = 'Warning'    // ! Non-blocking Warning
}

export interface LogEntry {
  deliveryId?: string
  /** Set when a user-role entry was produced by Agent Tower itself (wake-ups), not typed by a person. */
  origin?: 'SYSTEM_EVENT'
  textBlock?: TextBlockLifecycle
  id: string
  timestamp?: number
  type: LogType
  content: string
  title?: string
  isCollapsed?: boolean
  children?: LogEntry[]
  tool?: {
    action?: ActionType
    name?: string
    id?: string
    kind?: string
    status?: ToolStatus
    content?: ToolContent[]
    locations?: ToolLocation[]
    inputSummary?: string
    outputSummary?: string
  }
  tokenUsage?: {
    totalTokens: number
    modelContextWindow?: number
  }
  /** Tool output left out of the light log view; `content` is its prefix. */
  contentOmitted?: number
  cursorActivity?: {
    processingStartedAt?: number
    lastOutputAt?: number
  }
}

// ============ 标准化类型 (来自 server/output/types.ts) ============

export type NormalizedEntryType =
  | 'user_message'
  | 'user_feedback'
  | 'assistant_message'
  | 'tool_use'
  | 'system_message'
  | 'error_message'
  | 'warning_message'
  | 'thinking'
  | 'loading'
  | 'next_action'
  | 'token_usage_info'

export type ActionType =
  | 'file_read'
  | 'file_edit'
  | 'command_run'
  | 'search'
  | 'web_fetch'
  | 'tool'
  | 'task_create'
  | 'plan_presentation'
  | 'todo_management'
  | 'other'

export type ToolStatus =
  | 'created'
  | 'pending'
  | 'in_progress'
  | 'success'
  | 'failed'
  | 'denied'
  | 'pending_approval'
  | 'timed_out'

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'resource_link'; uri: string; name?: string }
  | { type: 'diff'; path: string; oldText?: string; newText: string }
  | { type: 'terminal'; terminalId: string }
  | { type: 'unsupported'; contentType: string }

export interface ToolLocation {
  path: string
  line?: number
}

export interface NormalizedEntry {
  id: string
  timestamp: number
  entryType: NormalizedEntryType
  content: string
  metadata?: {
    deliveryId?: string
    /** Set on user-role entries that Agent Tower produced itself (wake-ups) */
    origin?: 'SYSTEM_EVENT'
    textBlock?: TextBlockLifecycle
    /** Recoverable ACP protocol identity, independent of canonical entry/block IDs. */
    acpTextIdentity?: { sessionId: string; streamId: string; messageId: string }
    action?: ActionType
    toolName?: string
    toolId?: string
    toolKind?: string
    status?: ToolStatus
    toolContent?: ToolContent[]
    toolLocations?: ToolLocation[]
    toolInputSummary?: string
    toolOutputSummary?: string
    fileChanges?: Array<{
      type: 'write' | 'delete' | 'rename' | 'edit'
      path: string
      content?: string
      diff?: string
      from?: string
      to?: string
    }>
    tokenUsage?: {
      totalTokens?: number
      modelContextWindow?: number
    }
    error?: string
    warning?: string
    /** Agent todo list (for todo_management action) */
    todos?: Array<{ content: string; status: string; priority?: string | null }>
    todoOperation?: string
  }
  /**
   * Only in the light log view (`GET /sessions/:id/logs?view=light`): `content`
   * is a prefix of the full tool output, which has this many characters. The
   * full text is loaded on demand from `GET /sessions/:id/logs/entries`.
   */
  contentOmitted?: number
}

// ============ Log window (GET /sessions/:id/logs/window) ============

/**
 * Where a log window sits in the whole conversation. Entry indices are
 * absolute, so live patches keep their meaning: a patch at index `i` applies
 * to `entries[i - offset]` of the window.
 *
 * `E` defaults to this module's `NormalizedEntry`; the server passes its own
 * entry type.
 */
export interface SessionLogWindow<E = NormalizedEntry> {
  /** Absolute index of the window's first entry. */
  offset: number
  /** Entries in the whole conversation when it was read. */
  total: number
  /** `offset > 0`: older entries exist and load with `before=<offset>`. */
  hasOlder: boolean
  /**
   * Set only when the window starts inside a turn (a turn longer than the
   * server's cap): the user message that opened that turn, light-mapped, at
   * its absolute index. `null` when the window starts at a turn start, or when
   * no user message precedes it.
   */
  head: { index: number; entry: E } | null
}

/** Values the screen needs from the whole conversation, not just the window. */
export interface SessionLogSummary {
  /** Latest meaningful agent todo list (same choice as the web `useTodos`), or `null`. */
  todos: TodoItem[] | null
  /** Latest token usage with `totalTokens > 0`, or `null`. */
  tokenUsage: { totalTokens: number; modelContextWindow?: number } | null
}

/**
 * Answer of `GET /sessions/:id/logs/window`: the conversation's top-level
 * fields (`sessionId` when known, `seq`) with light `entries` for
 * `[window.offset, window.offset + entries.length)`.
 */
export interface SessionLogWindowResponse<E = NormalizedEntry> {
  sessionId?: string
  /** Sequence number of the last patch applied when the log was read (0 when absent). */
  seq: number
  entries: E[]
  window: SessionLogWindow<E>
  summary: SessionLogSummary
}

// ============ 映射函数 ============

/**
 * 获取工具调用的显示标题
 */
function getToolTitle(entry: NormalizedEntry): string {
  const toolName = entry.metadata?.toolName || 'Tool'
  const action = entry.metadata?.action
  const status = entry.metadata?.status

  // 根据 action 类型生成更友好的标题
  const actionLabels: Record<ActionType, string> = {
    file_read: 'Read File',
    file_edit: 'Edit File',
    command_run: 'Run Command',
    search: 'Search',
    web_fetch: 'Fetch URL',
    tool: 'Tool',
    task_create: 'Create Task',
    plan_presentation: 'Present Plan',
    todo_management: 'Manage Todo',
    other: 'Action',
  }

  // ACP supplies a human-readable title separately from its semantic kind.
  // Keep legacy parser labels stable while preferring the richer ACP title.
  const label = entry.metadata?.toolKind
    ? toolName
    : action
      ? actionLabels[action]
      : toolName

  // 添加状态后缀
  if (status === 'success') {
    return `${label} ✓`
  } else if (status === 'failed') {
    return `${label} ✗`
  } else if (status === 'pending_approval') {
    return `${label} (待审批)`
  }

  return label
}

/**
 * 将单个 NormalizedEntry 转换为 LogEntry（纯函数，供引用缓存调用）
 */
function convertNormalizedEntry(entry: NormalizedEntry): LogEntry | null {
  switch (entry.entryType) {
    case 'user_message':
    case 'user_feedback':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.User,
        content: entry.content,
        ...(entry.metadata?.deliveryId ? { deliveryId: entry.metadata.deliveryId } : {}),
        ...(entry.metadata?.origin === 'SYSTEM_EVENT' ? { origin: 'SYSTEM_EVENT' as const } : {}),
      }

    case 'assistant_message':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Assistant,
        content: entry.content,
        ...(entry.metadata?.textBlock ? { textBlock: entry.metadata.textBlock } : {}),
      }

    case 'next_action':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Action,
        content: entry.content,
      }

    case 'thinking':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Info,
        title: 'Thinking',
        content: entry.content,
      }

    case 'tool_use':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Tool,
        title: getToolTitle(entry),
        content: entry.content,
        ...(typeof entry.contentOmitted === 'number' ? { contentOmitted: entry.contentOmitted } : {}),
        isCollapsed: entry.metadata?.status === 'success',
        tool: {
          action: entry.metadata?.action,
          name: entry.metadata?.toolName,
          id: entry.metadata?.toolId,
          kind: entry.metadata?.toolKind,
          status: entry.metadata?.status,
          content: entry.metadata?.toolContent,
          locations: entry.metadata?.toolLocations,
          inputSummary: entry.metadata?.toolInputSummary,
          outputSummary: entry.metadata?.toolOutputSummary,
        },
      }

    case 'error_message':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Error,
        content: entry.content,
      }

    case 'warning_message':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Warning,
        content: entry.content,
      }

    case 'system_message':
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Info,
        content: entry.content,
        ...(entry.metadata?.textBlock ? { textBlock: entry.metadata.textBlock } : {}),
      }

    case 'loading':
      // loading 状态可以用 Cursor 表示
      return {
        id: entry.id,
        timestamp: entry.timestamp,
        type: LogType.Cursor,
        content: '',
        cursorActivity: {
          processingStartedAt: entry.timestamp,
        },
      }

    case 'token_usage_info':
      // token 使用信息 — 传递结构化数据供前端展示
      if (entry.metadata?.tokenUsage) {
        const { totalTokens = 0, modelContextWindow } = entry.metadata.tokenUsage
        return {
          id: entry.id,
          timestamp: entry.timestamp,
          type: LogType.Info,
          content: entry.content,
          tokenUsage: {
            totalTokens,
            modelContextWindow,
          },
        }
      }
      return null

    default:
      return null
  }
}

/**
 * NormalizedEntry → LogEntry 的引用缓存（P0-2 契约 §6②）。
 *
 * 结构化共享（`applyConversationPatch`）保证"未受影响的条目在文档版本之间保持
 * 同一引用"，但如果每次渲染都把整份 entries 重新映射成新的 LogEntry，
 * `LogStream` 里的每个 `memo()` 边界仍会整体失效。按条目对象缓存转换结果，
 * 让同一个 NormalizedEntry 始终产出同一个 LogEntry 对象。
 *
 * - key 是条目对象本身，因此快照整体替换后旧条目可被 GC；
 * - 前提是条目对象不被原地修改（P0-2 §3 的不可变约束；dev/test 由冻结兜底）；
 * - 畸形 patch 可能塞入非对象值，这类值不做缓存（WeakMap 只接受对象 key）。
 */
const logEntryByNormalizedEntry = new WeakMap<object, LogEntry | null>()

/**
 * 将单个 NormalizedEntry 转换为 LogEntry（结果按引用缓存，见上）
 */
export function normalizedEntryToLogEntry(entry: NormalizedEntry): LogEntry | null {
  if (typeof entry !== 'object' || entry === null) return convertNormalizedEntry(entry)
  const cached = logEntryByNormalizedEntry.get(entry)
  if (cached !== undefined) return cached
  const converted = convertNormalizedEntry(entry)
  logEntryByNormalizedEntry.set(entry, converted)
  return converted
}

/**
 * 批量转换 NormalizedEntry 数组为 LogEntry 数组
 *
 * 注意：**每次调用都返回新数组**（调用方 `useNormalizedLogs` 会往结果里 push
 * 一个 cursor 条目），但数组元素在条目引用不变时保持同一对象。
 */
export function normalizedEntriesToLogEntries(entries: NormalizedEntry[]): LogEntry[] {
  const result: LogEntry[] = []
  for (const entry of entries) {
    const converted = normalizedEntryToLogEntry(entry)
    if (converted !== null) result.push(converted)
  }
  return result
}

/**
 * 创建一个 loading cursor entry
 */
export function createCursorEntry(cursorActivity?: LogEntry['cursorActivity']): LogEntry {
  return {
    id: `cursor-${Date.now()}`,
    timestamp: cursorActivity?.processingStartedAt ?? Date.now(),
    type: LogType.Cursor,
    content: '',
    cursorActivity,
  }
}
