/**
 * Log windows: one page of a conversation instead of the whole document
 * (`GET /sessions/:id/logs/window`).
 *
 * A long-lived session holds thousands of entries while the screen shows only
 * the end, so the client loads the last page first and older pages when the
 * user scrolls up. A page starts at a turn start (the user message that opened
 * the turn) so it never shows half a turn. When one turn is longer than
 * `LOG_WINDOW_CAP`, the page starts inside it and `head` carries the turn's
 * user message, so the client can still show the question and the duration.
 *
 * Indices are absolute (the whole document's), so live patches keep their
 * meaning. Only the window and the head are mapped to light entries (see
 * log-view.ts), never the whole conversation, and nothing is mutated: live
 * entries are shared with the MsgStore snapshot cache.
 */
import type { SessionLogSummary, SessionLogWindowResponse } from '@agent-tower/shared';
import { toLightEntry } from './log-view.js';
import type { NormalizedConversation, NormalizedEntry, TodoItem } from './types.js';

/** Largest `tail` or `limit` one request may ask for. */
export const LOG_WINDOW_MAX_SIZE = 1000;
/** `limit` of a `before` page when the request leaves it out. */
export const LOG_WINDOW_DEFAULT_LIMIT = 300;
/**
 * Most entries in one window. Stored turns have at most 1,650 entries and a
 * 300-entry tail aligned to a turn start is at most 1,437 (2026-12-18), so
 * this only guards against future, longer turns.
 */
export const LOG_WINDOW_CAP = 2000;

/** The end of the conversation, or the page that ends just before `before`. */
export type LogWindowRequest =
  | { kind: 'tail'; size: number }
  | { kind: 'before'; before: number; size: number };

/** Entries `[start, end)`; `headIndex` is set only when the window starts inside a turn. */
export interface LogWindowRange {
  start: number;
  end: number;
  headIndex: number | null;
}

export type LogWindowResponse = SessionLogWindowResponse<NormalizedEntry>;

/** Turn boundaries, as the web client splits turns (`LogType.User`). */
export function isTurnStart(entry: unknown): boolean {
  const type = (entry as NormalizedEntry | null | undefined)?.entryType;
  return type === 'user_message' || type === 'user_feedback';
}

/**
 * Picks the window for a request:
 * 1. `target = max(0, end - size)`;
 * 2. the window starts at the last turn start at or before `target`, else 0;
 * 3. if that makes it longer than `cap`, it starts at `end - cap` instead and
 *    `headIndex` is the nearest turn start before it (`null` if none).
 *
 * Pages requested with `before` set to the previous window's offset end where
 * that window starts, so consecutive pages cover the log without gaps or
 * overlaps, and each page is non-empty while `end > 0`.
 */
export function alignLogWindow(entries: readonly unknown[], request: LogWindowRequest, cap = LOG_WINDOW_CAP): LogWindowRange {
  const total = entries.length;
  const end = request.kind === 'tail' ? total : Math.min(request.before, total);
  const target = Math.max(0, end - request.size);
  let start = target;
  while (start > 0 && !isTurnStart(entries[start])) start--;
  if (end - start <= cap) return { start, end, headIndex: null };

  start = end - cap;
  let headIndex: number | null = null;
  for (let index = start - 1; index >= 0; index--) {
    if (isTurnStart(entries[index])) {
      headIndex = index;
      break;
    }
  }
  return { start, end, headIndex };
}

/** Same test as the web `useTodos`: every item has non-blank content and a status. */
function isMeaningfulTodoList(todos: unknown): todos is TodoItem[] {
  return Array.isArray(todos)
    && todos.length > 0
    && todos.every((item: Partial<TodoItem> | null) => (
      typeof item?.content === 'string' && item.content.trim().length > 0 && Boolean(item.status)
    ));
}

/**
 * Values the screen takes from the whole conversation, not only the window:
 * - `todos`: the web `useTodos` choice — the meaningful `todo_management`
 *   list with the latest timestamp, the later entry on a tie;
 * - `tokenUsage`: the last `token_usage_info` entry with `totalTokens > 0`
 *   (the web `useTokenUsage` choice).
 */
export function summarizeLog(entries: readonly NormalizedEntry[]): SessionLogSummary {
  let todos: TodoItem[] | null = null;
  // Starts at 0 like `useTodos`, which also skips entries without a timestamp.
  let todosTimestamp = 0;
  let usage: { totalTokens: number; modelContextWindow?: unknown } | null = null;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const metadata = entry.metadata;
    if (entry.entryType === 'tool_use') {
      if (
        metadata?.action === 'todo_management'
        && isMeaningfulTodoList(metadata.todos)
        && entry.timestamp >= todosTimestamp
      ) {
        todos = metadata.todos;
        todosTimestamp = entry.timestamp;
      }
    } else if (entry.entryType === 'token_usage_info') {
      const tokenUsage = metadata?.tokenUsage;
      if (typeof tokenUsage?.totalTokens === 'number' && tokenUsage.totalTokens > 0) {
        usage = tokenUsage as { totalTokens: number; modelContextWindow?: unknown };
      }
    }
  }
  const tokenUsage = usage === null
    ? null
    : typeof usage.modelContextWindow === 'number'
      ? { totalTokens: usage.totalTokens, modelContextWindow: usage.modelContextWindow }
      : { totalTokens: usage.totalTokens };
  return { todos, tokenUsage };
}

/**
 * The answer for one window: the conversation's top-level fields except
 * `entries`, `seq` (0 when absent), the light entries of the window, its
 * position and the summary. Work is proportional to the window, except for
 * the summary's linear scan.
 */
export function buildLogWindow(conversation: NormalizedConversation, request: LogWindowRequest): LogWindowResponse {
  const { entries: allEntries, seq, ...fields } = conversation;
  const entries = Array.isArray(allEntries) ? allEntries : [];
  const { start, end, headIndex } = alignLogWindow(entries, request);
  return {
    ...fields,
    seq: typeof seq === 'number' ? seq : 0,
    entries: entries.slice(start, end).map((entry) => toLightEntry(entry)),
    window: {
      offset: start,
      total: entries.length,
      hasOlder: start > 0,
      head: headIndex === null ? null : { index: headIndex, entry: toLightEntry(entries[headIndex]) },
    },
    summary: summarizeLog(entries),
  };
}
