/**
 * Log windows in the browser (update 1 of
 * `docs/long-conversation-loading-2026-12-18.md`, section 5.1).
 *
 * The light log view opens with the end of a conversation
 * (`GET /sessions/:id/logs/window?tail=300`) and loads older pages when the
 * reader scrolls up (`?before=<offset>&limit=300`). The store then holds the
 * entries `[offset, offset + entries.length)` plus `window`; a conversation
 * without `window` is a whole document at offset 0, exactly as before.
 *
 * Live patches keep the server's absolute indices, so each batch is translated
 * here before the structural-sharing patch module applies it. Everything in
 * this module is pure; the store commits the results.
 */
import type { Operation } from 'fast-json-patch'
import type { NormalizedEntry, SessionLogWindowResponse } from '@agent-tower/shared/log-adapter'
import {
  applyConversationPatch,
  freezeAdoptedInDev,
  parseArrayIndex,
  type ConversationPatchFailureKind,
  type NormalizedConversation,
} from './conversation-patch.js'

/** Entries the first window asks for (`tail`) and each older page adds (`limit`). */
export const LOG_WINDOW_PAGE_SIZE = 300

type ConversationWindow = NonNullable<NormalizedConversation['window']>

/** Turn boundaries, as the server aligns windows and the log view splits turns. */
export function isTurnStart(entry: NormalizedEntry | undefined): boolean {
  return entry?.entryType === 'user_message' || entry?.entryType === 'user_feedback'
}

/** Absolute index just past the last loaded entry. */
export function windowEnd(conversation: NormalizedConversation): number {
  return (conversation.window?.offset ?? 0) + conversation.entries.length
}

/**
 * The loaded entries with the window's `head` in front: the user message of a
 * turn the window starts inside, so the view still shows its question and
 * duration. Patches never target the head.
 */
export function entriesWithHead(conversation: NormalizedConversation): NormalizedEntry[] {
  const head = conversation.window?.head
  return head ? [head.entry, ...conversation.entries] : conversation.entries
}

function isSafeIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * A `GET /sessions/:id/logs/window` answer as a stored conversation. Keeps the
 * document's top-level fields (`sessionId`, `seq`); malformed parts read as
 * empty, like `normalizeServerConversation` does for whole documents.
 */
export function normalizeWindowResponse(response: SessionLogWindowResponse): NormalizedConversation {
  const {
    entries: rawEntries,
    window: rawWindow,
    summary: rawSummary,
    ...fields
  } = (response ?? {}) as Partial<SessionLogWindowResponse>
  const entries = Array.isArray(rawEntries) ? rawEntries : []
  const offset = isSafeIndex(rawWindow?.offset) ? rawWindow.offset : 0
  const total = Math.max(isSafeIndex(rawWindow?.total) ? rawWindow.total : 0, offset + entries.length)
  const rawHead = rawWindow?.head
  const head = rawHead && isSafeIndex(rawHead.index) && rawHead.index < offset
    && typeof rawHead.entry === 'object' && rawHead.entry !== null
    ? { index: rawHead.index, entry: rawHead.entry }
    : null
  return {
    ...fields,
    entries,
    isTruncated: false,
    window: { offset, total, hasOlder: offset > 0, head },
    summary: {
      todos: Array.isArray(rawSummary?.todos) ? rawSummary.todos : null,
      tokenUsage: rawSummary?.tokenUsage && typeof rawSummary.tokenUsage === 'object'
        ? rawSummary.tokenUsage
        : null,
    },
  }
}

// ============ Patches ============

export type WindowPatchTranslation =
  | {
      kind: 'apply'
      /** The batch in window indices, in order, without the skipped ops. */
      operations: Operation[]
      /** In-place changes to entries below the window, with their absolute paths. */
      skipped: Operation[]
    }
  | { kind: 'reload'; reason: string }

export type WindowPatchResult =
  | { ok: true; conversation: NormalizedConversation; skipped: Operation[] }
  | { ok: false; kind: ConversationPatchFailureKind | 'reload'; reason: string }

interface EntryPath {
  index: number
  /** Path segments after `/entries/{i}`. */
  rest: string[]
}

/** `/entries/{i}...` with a canonical index (the patch module's rule), else `undefined`. */
function entryPath(operation: Operation): EntryPath | undefined {
  const path = (operation as { path?: unknown } | null)?.path
  if (typeof path !== 'string' || !path.startsWith('/entries/')) return undefined
  const [, , segment = '', ...rest] = path.split('/')
  const index = parseArrayIndex(segment)
  return index === undefined ? undefined : { index, rest }
}

/**
 * Ops that change one existing entry in place: `replace /entries/{i}`,
 * `.../content`, `.../metadata/status` and `add .../metadata`. Below the window
 * they are skipped, because that entry is not loaded; an older page read later
 * already carries the change.
 */
function isInPlaceChange(op: unknown, rest: string[]): boolean {
  if (op === 'replace') {
    return rest.length === 0
      || (rest.length === 1 && rest[0] === 'content')
      || (rest.length === 2 && rest[0] === 'metadata' && rest[1] === 'status')
  }
  return op === 'add' && rest.length === 1 && rest[0] === 'metadata'
}

/**
 * Rewrites a batch with absolute indices for a window starting at `offset`.
 *
 * - `/entries/{i}...` with `i >= offset` becomes `/entries/{i - offset}...`;
 * - in-place changes below the window are skipped and reported;
 * - an insert below the window (`add /entries/{i}`, `i < offset`) shifts every
 *   loaded index and `replace /entries` replaces the whole history (ACP history
 *   reload): both reload the window;
 * - anything else (`add /sessionId`, unknown shapes) passes through unchanged,
 *   so the patch module applies it or rejects the batch as it does today.
 *
 * Ops keep their order.
 */
export function translateWindowPatch(patch: readonly Operation[], offset: number): WindowPatchTranslation {
  const operations: Operation[] = []
  const skipped: Operation[] = []
  for (const operation of patch) {
    const op = (operation as { op?: unknown } | null)?.op
    if (op === 'replace' && (operation as { path?: unknown }).path === '/entries') {
      return { kind: 'reload', reason: 'replace /entries reloads the window' }
    }
    const target = entryPath(operation)
    if (!target) {
      operations.push(operation)
    } else if (target.index >= offset) {
      operations.push(offset === 0 ? operation : {
        ...operation,
        path: ['', 'entries', String(target.index - offset), ...target.rest].join('/'),
      } as Operation)
    } else if (op === 'add' && target.rest.length === 0) {
      return { kind: 'reload', reason: `insert below the window at ${target.index}` }
    } else if (isInPlaceChange(op, target.rest)) {
      skipped.push(operation)
    } else {
      // An unknown shape: the patch module rejects the batch with its warning.
      operations.push(operation)
    }
  }
  return { kind: 'apply', operations, skipped }
}

/**
 * Applies a live batch to a window, or to a whole document as before. After
 * applying, `window.total` is at least the absolute end of the loaded entries.
 * Never mutates its input; a failure leaves nothing half-applied.
 */
export function applyWindowPatch(
  conversation: NormalizedConversation,
  patch: readonly Operation[],
): WindowPatchResult {
  const window = conversation.window
  if (!window || !Array.isArray(patch)) {
    const result = applyConversationPatch(conversation, patch)
    return result.ok ? { ok: true, conversation: result.conversation, skipped: [] } : result
  }
  const translation = translateWindowPatch(patch, window.offset)
  if (translation.kind === 'reload') return { ok: false, kind: 'reload', reason: translation.reason }
  if (translation.operations.length === 0) {
    return { ok: true, conversation, skipped: translation.skipped }
  }
  const result = applyConversationPatch(conversation, translation.operations)
  if (!result.ok) return result
  const next = result.conversation
  const end = window.offset + next.entries.length
  return {
    ok: true,
    conversation: end > window.total ? withWindow(next, { ...window, total: end }) : next,
    skipped: translation.skipped,
  }
}

function withWindow(conversation: NormalizedConversation, window: ConversationWindow): NormalizedConversation {
  return { ...conversation, window: freezeAdoptedInDev(window) }
}

// ============ Pages ============

/**
 * A fresh tail window keeps the cached entries below it, so reading old history
 * is not interrupted by a reconnect, the end-of-turn revalidation or a return
 * to the task. The two are joined when they touch or overlap
 * (`cached.offset < fresh.offset <= cached end`) and, where they overlap, agree
 * on the entry at `fresh.offset`. The joined window starts at `cached.offset`
 * with the cached `hasOlder` and `head` and takes everything else from `fresh`.
 *
 * Returns `fresh` itself when they cannot be joined or the cached window is
 * marked `historyOutdated` (a patch could not be applied to it).
 */
export function mergeFreshTail(
  cached: NormalizedConversation | undefined,
  fresh: NormalizedConversation,
): NormalizedConversation {
  const cachedWindow = cached?.window
  const freshWindow = fresh.window
  if (!cached || !cachedWindow || !freshWindow || cached.historyOutdated) return fresh
  const cachedEnd = cachedWindow.offset + cached.entries.length
  if (freshWindow.offset <= cachedWindow.offset || freshWindow.offset > cachedEnd) return fresh
  const kept = freshWindow.offset - cachedWindow.offset
  if (
    kept < cached.entries.length
    && fresh.entries.length > 0
    && cached.entries[kept]?.id !== fresh.entries[0]?.id
  ) {
    // The server's history changed under the cached pages (an ACP history reload).
    return fresh
  }
  const entries = cached.entries.slice(0, kept).concat(fresh.entries)
  return {
    ...fresh,
    entries,
    window: {
      offset: cachedWindow.offset,
      total: Math.max(freshWindow.total, cachedWindow.offset + entries.length),
      hasOlder: cachedWindow.hasOlder,
      head: cachedWindow.head,
    },
  }
}

export type PrependResult =
  | { ok: true; conversation: NormalizedConversation }
  | { ok: false; reason: string }

/**
 * Puts an older page (`before=<offset>`) in front of a window. The page must end
 * exactly where the window starts; the result takes `offset`, `hasOlder` and
 * `head` from the page (a head at or above the new offset is dropped) and the
 * page's summary, which was read later than the window's.
 */
export function prependOlderPage(current: NormalizedConversation, page: NormalizedConversation): PrependResult {
  const window = current.window
  const pageWindow = page.window
  if (!window || !pageWindow) return { ok: false, reason: 'not a log window' }
  if (page.entries.length === 0) return { ok: false, reason: 'empty older page' }
  const pageEnd = pageWindow.offset + page.entries.length
  if (pageEnd !== window.offset) {
    return { ok: false, reason: `older page ends at ${pageEnd}, window starts at ${window.offset}` }
  }
  const offset = pageWindow.offset
  const entries = page.entries.concat(current.entries)
  return {
    ok: true,
    conversation: {
      ...current,
      entries,
      summary: page.summary ?? current.summary,
      window: {
        offset,
        total: Math.max(window.total, offset + entries.length),
        hasOlder: pageWindow.hasOlder,
        head: pageWindow.head && pageWindow.head.index < offset ? pageWindow.head : null,
      },
    },
  }
}

/**
 * Shrinks a window kept in memory after its view closed: it starts at the
 * first turn start at or after `entries.length - keep`, with `hasOlder` set and
 * no head. Without a turn start in that range the window stays as it is, so a
 * turn is never cut.
 */
export function truncateWindow(conversation: NormalizedConversation, keep: number): NormalizedConversation {
  const window = conversation.window
  const { entries } = conversation
  if (!window || entries.length <= keep) return conversation
  for (let index = entries.length - keep; index < entries.length; index += 1) {
    if (!isTurnStart(entries[index])) continue
    return {
      ...conversation,
      entries: entries.slice(index),
      window: { offset: window.offset + index, total: window.total, hasOlder: true, head: null },
    }
  }
  return conversation
}

// ============ Older history for the log view ============

/** State of the history above a log window, as the log view needs it. */
export interface OlderLogHistory {
  /** Entries exist above the loaded ones. */
  hasOlder: boolean
  /** An older page is being loaded. */
  isLoading: boolean
  /** The last older-page request failed; the view offers a retry and never retries on its own. */
  error: boolean
  /** Loads the previous page; ignored while one is loading or nothing is older. */
  load: () => void
  /** Absolute index of the first loaded entry; it decreases when a page is prepended. */
  offset: number
  /** Timestamp of the first loaded entry, the head included. */
  firstLoadedAt?: number
}
