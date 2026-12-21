import { create } from 'zustand'
import type { Operation } from 'fast-json-patch'
import {
  freezeAdoptedInDev,
  freezeConversationInDev,
  freezeConversationWrapperInDev,
  type ConversationPatchFailureKind,
  type NormalizedConversation,
} from './conversation-patch.js'
import {
  applyWindowPatch,
  prependOlderPage,
  truncateWindow,
  windowEnd,
} from './conversation-window.js'

export type { NormalizedConversation } from './conversation-patch.js'

const EMPTY_CONVERSATION: NormalizedConversation = { entries: [], isTruncated: false }

const MAX_CACHED_SESSIONS = 50
const TRUNCATE_ENTRIES = 500

/**
 * Outcome of one live patch batch. `skipped` lists the in-place changes to
 * entries below a log window (absolute paths), which were not applied because
 * those entries are not loaded. Every failure means the caller reloads.
 */
export type SessionPatchOutcome =
  | { ok: true; skipped: Operation[] }
  | { ok: false; kind: ConversationPatchFailureKind | 'reload' | 'missing'; reason: string }

interface SessionLogState {
  conversations: Record<string, NormalizedConversation>
  accessOrder: string[]

  setConversation: (sessionId: string, data: NormalizedConversation) => void
  /**
   * Apply a JSON Patch to a session's conversation.
   * If `seq` is provided, patches with seq <= stored seq are silently skipped (already applied).
   * Returns false if the session is not in the store or the patch fails.
   */
  applyPatch: (sessionId: string, patch: Operation[], seq?: number) => boolean
  /**
   * `applyPatch` with details: indices are translated for a log window, and
   * the outcome lists the ops skipped below it. A failure on a window also
   * marks it `historyOutdated`, so the reload that follows does not keep its
   * older pages.
   */
  applySessionPatch: (sessionId: string, patch: Operation[], seq?: number) => SessionPatchOutcome
  /**
   * Puts an older page in front of a session's log window. Returns false when
   * the page does not end where the window starts; the store is then unchanged.
   */
  prependOlderPage: (sessionId: string, page: NormalizedConversation) => boolean
  /** Makes the next tail load replace the session's window instead of keeping its older pages. */
  markHistoryOutdated: (sessionId: string) => void
  touchAccess: (sessionId: string) => void
  /**
   * Truncate a session's entries to the last TRUNCATE_ENTRIES.
   * Call this when a RUNNING session becomes terminal.
   * A log window is cut at a turn start instead and records the cut in its
   * `offset` and `hasOlder`, so its older pages load again on demand.
   */
  truncateSession: (sessionId: string) => void
  removeSession: (sessionId: string) => void
  getConversation: (sessionId: string) => NormalizedConversation | undefined
  clear: () => void
}

function conversationSeq(conversation?: NormalizedConversation): number {
  return typeof conversation?.seq === 'number' ? conversation.seq : 0
}

function lastEntryId(conversation?: NormalizedConversation): string | undefined {
  return conversation?.entries.at(-1)?.id
}

function lastEntryFingerprint(conversation?: NormalizedConversation): string | undefined {
  const entry = conversation?.entries.at(-1)
  if (!entry) return undefined
  return JSON.stringify(entry)
}

export function normalizeServerConversation(data: NormalizedConversation): NormalizedConversation {
  return {
    ...data,
    entries: Array.isArray(data.entries) ? data.entries : [],
    isTruncated: false,
  }
}

export function shouldReplaceConversationWithSnapshot(
  cached: NormalizedConversation | undefined,
  snapshot: NormalizedConversation,
): boolean {
  if (!cached) return true
  if (cached.isTruncated) return true
  if (cached.historyOutdated) return true
  // A whole document holds more than any window of the same conversation.
  if (cached.window && !snapshot.window) return true

  const cachedSeq = conversationSeq(cached)
  const snapshotSeq = conversationSeq(snapshot)

  if (snapshotSeq > cachedSeq) return true
  if (snapshotSeq < cachedSeq) return false

  // Windows hold different amounts of history; compare where they end.
  // For whole documents this is the entry count, as before.
  const cachedEnd = windowEnd(cached)
  const snapshotEnd = windowEnd(snapshot)
  if (snapshotEnd > cachedEnd) return true
  if (snapshotEnd < cachedEnd) return false

  const cachedLastId = lastEntryId(cached)
  const snapshotLastId = lastEntryId(snapshot)
  if (snapshotLastId && cachedLastId && snapshotLastId !== cachedLastId) return true

  const cachedLastFingerprint = lastEntryFingerprint(cached)
  const snapshotLastFingerprint = lastEntryFingerprint(snapshot)
  return Boolean(
    snapshotLastFingerprint &&
    cachedLastFingerprint &&
    snapshotLastFingerprint !== cachedLastFingerprint,
  )
}

function evictLRU(
  conversations: Record<string, NormalizedConversation>,
  accessOrder: string[],
): { conversations: Record<string, NormalizedConversation>; accessOrder: string[] } {
  while (accessOrder.length > MAX_CACHED_SESSIONS) {
    const evicted = accessOrder[0]
    accessOrder = accessOrder.slice(1)
    const { [evicted]: _evicted, ...rest } = conversations
    void _evicted
    conversations = rest
  }
  return { conversations, accessOrder }
}

export const useSessionLogStore = create<SessionLogState>((set, get) => ({
  conversations: {},
  accessOrder: [],

  setConversation: (sessionId, data) => {
    set((state) => {
      const newOrder = state.accessOrder.filter(id => id !== sessionId)
      newOrder.push(sessionId)
      const newConversations = {
        ...state.conversations,
        [sessionId]: freezeConversationWrapperInDev({
          ...freezeConversationInDev(data),
          isTruncated: data.isTruncated ?? false,
        }),
      }
      return evictLRU(newConversations, newOrder)
    })
  },

  applyPatch: (sessionId, patch, seq) => get().applySessionPatch(sessionId, patch, seq).ok,

  applySessionPatch: (sessionId, patch, seq) => {
    const current = get().conversations[sessionId]
    if (!current) return { ok: false, kind: 'missing', reason: 'session is not loaded' }
    // Dedupe: patches with seq <= currentSeq are already applied (snapshot
    // fetched after the patch was broadcast, so it's baked into the snapshot).
    // Returning ok signals "handled" — caller must not treat this as an error.
    if (typeof seq === 'number' && typeof current.seq === 'number' && seq <= current.seq) {
      return { ok: true, skipped: [] }
    }
    // Structural sharing (P0-2): the patch module returns a document that keeps
    // every untouched entry reference; it never half-applies a batch. A log
    // window translates the batch's absolute indices first.
    const result = applyWindowPatch(current, patch)
    if (!result.ok) {
      // Patch apply failed — store drifted from server. Caller resets snapshot
      // state and refetches the authoritative state. `unsupported` already
      // emitted its own structured warning; `failed` keeps today's error log.
      if (result.kind === 'failed') {
        console.error('[sessionLogStore] applyPatch failed:', result.reason)
      }
      if (current.window && !current.historyOutdated) {
        set((state) => ({
          conversations: {
            ...state.conversations,
            [sessionId]: freezeConversationWrapperInDev({ ...current, historyOutdated: true }),
          },
        }))
      }
      return { ok: false, kind: result.kind, reason: result.reason }
    }
    const next: NormalizedConversation = freezeConversationWrapperInDev({
      ...result.conversation,
      seq: typeof seq === 'number' ? seq : current.seq,
      isTruncated: current.isTruncated ?? false,
    })
    set((state) => ({
      conversations: { ...state.conversations, [sessionId]: next },
    }))
    return { ok: true, skipped: result.skipped }
  },

  prependOlderPage: (sessionId, page) => {
    const current = get().conversations[sessionId]
    if (!current) return false
    const result = prependOlderPage(current, freezeConversationInDev(page))
    if (!result.ok) {
      console.warn('[sessionLogStore] older log page rejected:', result.reason)
      return false
    }
    const next = freezeConversationWrapperInDev({
      ...result.conversation,
      window: freezeAdoptedInDev(result.conversation.window),
    })
    set((state) => ({
      conversations: { ...state.conversations, [sessionId]: next },
    }))
    return true
  },

  markHistoryOutdated: (sessionId) => {
    set((state) => {
      const conversation = state.conversations[sessionId]
      if (!conversation?.window || conversation.historyOutdated) return state
      return {
        conversations: {
          ...state.conversations,
          [sessionId]: freezeConversationWrapperInDev({ ...conversation, historyOutdated: true }),
        },
      }
    })
  },

  touchAccess: (sessionId) => {
    set((state) => {
      const idx = state.accessOrder.indexOf(sessionId)
      if (idx === -1 || idx === state.accessOrder.length - 1) return state
      const newOrder = [...state.accessOrder]
      newOrder.splice(idx, 1)
      newOrder.push(sessionId)
      return { accessOrder: newOrder }
    })
  },

  truncateSession: (sessionId) => {
    set((state) => {
      const conv = state.conversations[sessionId]
      if (!conv || conv.entries.length <= TRUNCATE_ENTRIES) return state
      if (conv.window) {
        const truncated = truncateWindow(conv, TRUNCATE_ENTRIES)
        if (truncated === conv) return state
        return {
          conversations: {
            ...state.conversations,
            [sessionId]: freezeConversationWrapperInDev({
              ...truncated,
              window: freezeAdoptedInDev(truncated.window),
            }),
          },
        }
      }
      return {
        conversations: {
          ...state.conversations,
          [sessionId]: freezeConversationWrapperInDev({
            ...conv,
            entries: conv.entries.slice(-TRUNCATE_ENTRIES),
            isTruncated: true,
          }),
        },
      }
    })
  },

  removeSession: (sessionId) => {
    set((state) => {
      const { [sessionId]: _removed, ...rest } = state.conversations
      void _removed
      return {
        conversations: rest,
        accessOrder: state.accessOrder.filter(id => id !== sessionId),
      }
    })
  },

  getConversation: (sessionId) => {
    return get().conversations[sessionId]
  },

  clear: () => {
    set({ conversations: {}, accessOrder: [] })
  },
}))

export { EMPTY_CONVERSATION, TRUNCATE_ENTRIES }
