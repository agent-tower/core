import { useEffect, useRef, useCallback, useState, useMemo } from 'react'
import type { Operation } from 'fast-json-patch'
import { socketManager } from '../manager.js'
import {
  ClientEvents,
  ServerEvents,
  type SessionPatchPayload,
  type SessionIdPayload,
  type SessionExitPayload,
  type SessionErrorPayload,
} from '@agent-tower/shared/socket'
import { SessionStatus } from '@agent-tower/shared'
import {
  type NormalizedEntry,
  type LogEntry,
  type SessionLogSummary,
  type SessionLogWindowResponse,
  normalizedEntriesToLogEntries,
  createCursorEntry,
} from '@agent-tower/shared/log-adapter'
import { apiClient } from '../../api-client.js'
import {
  LOG_WINDOW_PAGE_SIZE,
  applyWindowPatch,
  mergeFreshTail,
  normalizeWindowResponse,
  type OlderLogHistory,
} from '@/stores/conversation-window.js'
import {
  useSessionLogStore,
  EMPTY_CONVERSATION,
  normalizeServerConversation,
  shouldReplaceConversationWithSnapshot,
  type NormalizedConversation,
} from '@/stores/session-log-store.js'

const DEBUG_LOGS = import.meta.env.VITE_DEBUG_LOGS === 'true'
const TERMINAL_REVALIDATE_DELAY_MS = 1500
const SNAPSHOT_RETRY_DELAYS_MS = [250, 1000, 3000] as const
const SNAPSHOT_BACKGROUND_RETRY_MS = 10_000

interface SnapshotRequest {
  controller: AbortController
  epoch: number
  promise: Promise<boolean>
  reloadRequested: boolean
}

/** One `before=<offset>` request of a log window (at most one at a time). */
interface OlderPageRequest {
  sessionId: string
  /** `windowGenerationRef` when the request started; a reloaded window discards the page. */
  generation: number
  /** Window offset the page has to end at. */
  offset: number
  controller: AbortController
  /**
   * Live ops skipped below the window while the page loads, with their `seq`.
   * Those newer than the page are applied once it is in front of the window.
   */
  skipped: Array<{ seq?: number; operations: Operation[] }>
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function isRetryableSnapshotError(error: unknown): boolean {
  if (isAbortError(error)) return false
  const status = typeof error === 'object' && error !== null && 'status' in error
    ? (error as { status?: unknown }).status
    : undefined
  if (typeof status !== 'number') return true
  return status === 408 || status === 429 || status >= 500
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', handleAbort)
      resolve(true)
    }, delayMs)
    const handleAbort = () => {
      window.clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', handleAbort, { once: true })
  })
}

function isTerminalStatus(status?: SessionStatus | string): boolean {
  return status === SessionStatus.COMPLETED
    || status === SessionStatus.FAILED
    || status === SessionStatus.CANCELLED
}

function conversationSeq(conversation?: NormalizedConversation): number {
  return typeof conversation?.seq === 'number' ? conversation.seq : 0
}

function shouldShowOutputCursor(status?: SessionStatus | string): boolean {
  return !isTerminalStatus(status)
}

function isUserEntry(entry: NormalizedEntry): boolean {
  return entry.entryType === 'user_message' || entry.entryType === 'user_feedback'
}

function isAgentOutputEntry(entry: NormalizedEntry): boolean {
  return !isUserEntry(entry)
    && entry.entryType !== 'loading'
    && entry.entryType !== 'token_usage_info'
    && entry.content.trim() !== ''
}

/**
 * Activity of the latest turn. A log window passes its `head` (the user
 * message of a turn the window starts inside), so that turn keeps its start.
 */
function getPersistedCursorActivity(
  entries: NormalizedEntry[],
  sessionStartedAt?: number,
  head?: NormalizedEntry,
): LogEntry['cursorActivity'] {
  let processingStartedAt = sessionStartedAt
  let lastOutputAt: number | undefined
  let fallbackStartedAt: number | undefined

  const visit = (entry: NormalizedEntry) => {
    fallbackStartedAt ??= entry.timestamp
    if (isUserEntry(entry)) {
      processingStartedAt = entry.timestamp
      lastOutputAt = undefined
    } else if (isAgentOutputEntry(entry)) {
      processingStartedAt ??= entry.timestamp
      lastOutputAt = entry.timestamp
    }
  }
  if (head) visit(head)
  for (const entry of entries) visit(entry)

  return {
    processingStartedAt: processingStartedAt ?? fallbackStartedAt,
    lastOutputAt,
  }
}

function parseTimestamp(value?: string | number | null): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const timestamp = Date.parse(value)
  return Number.isNaN(timestamp) ? undefined : timestamp
}

/** `offset`: absolute index of `entries[0]` (a log window); patches use absolute indices. */
function patchTouchesAgentOutput(patch: Operation[], entries: NormalizedEntry[], offset = 0): boolean {
  return patch.some((operation) => {
    if (operation.op === 'remove') return false
    const match = operation.path.match(/^\/entries\/(\d+)(?:\/|$)/)
    if (!match) return false
    const entry = entries[Number(match[1]) - offset]
    return entry ? isAgentOutputEntry(entry) : false
  })
}

function conversationActivity(conversation: NormalizedConversation | undefined, sessionStartedAt?: number) {
  return getPersistedCursorActivity(conversation?.entries ?? [], sessionStartedAt, conversation?.window?.head?.entry)
}

interface UseNormalizedLogsOptions {
  sessionId: string
  /**
   * `light` downloads long tool outputs as a prefix (`contentOmitted` holds the
   * full length). Only views that load the rest on demand may ask for it: a
   * `LogStream` given this `sessionId`. It also loads the conversation as a
   * window: the end first (`/logs/window?tail=300`), older pages through
   * `loadOlder()`, which the view calls through `olderHistory`.
   */
  logView?: 'light' | 'full'
  sessionStatus?: SessionStatus | string
  sessionStartedAt?: string | number | null
  sessionEndedAt?: string | number | null
  onAgentSessionId?: (agentSessionId: string) => void
  onExit?: (exitCode: number) => void
  onError?: (message: string) => void
}

interface UseNormalizedLogsReturn {
  isConnected: boolean
  isAttached: boolean
  isLoadingSnapshot: boolean
  isOutputActive: boolean
  lastExitAt: number | null
  logs: LogEntry[]
  /** Loaded entries; for a log window only the window, without its `head`. */
  entries: NormalizedEntry[]
  agentSessionId: string | null
  attach: () => Promise<boolean>
  sendInput: (data: string) => void
  clearLogs: () => void
  /** Entries exist above the loaded window (light view only). */
  hasOlder: boolean
  isLoadingOlder: boolean
  /** Error of the last older-page request, `null` when none; cleared by `loadOlder()`. */
  olderError: unknown
  /** Loads the page before the window; one request at a time. */
  loadOlder: () => void
  /** Whole-conversation todos and token usage that came with the window. */
  summary: SessionLogSummary | null
  /** `LogStream`'s `olderHistory` prop; `undefined` unless the log is a window. */
  olderHistory: OlderLogHistory | undefined
}

/**
 * Normalized log stream hook.
 *
 * Manages WebSocket subscription for a session and stores conversation
 * data in the global Zustand sessionLogStore so it persists across
 * task switches. All SESSION_* events are now broadcast to the entire
 * namespace (no room filtering), so the hook filters by sessionId.
 */
export function useNormalizedLogs(options: UseNormalizedLogsOptions): UseNormalizedLogsReturn {
  const {
    sessionId,
    logView = 'full',
    sessionStatus,
    sessionStartedAt: sessionStartedAtInput,
    sessionEndedAt: sessionEndedAtInput,
    onAgentSessionId,
    onExit,
    onError,
  } = options
  const sessionStartedAt = parseTimestamp(sessionStartedAtInput)
  const sessionEndedAt = parseTimestamp(sessionEndedAtInput)

  const [isConnected, setIsConnected] = useState(() => socketManager.isConnected())
  const [isAttached, setIsAttached] = useState(false)
  const [isLoadingSnapshot, setIsLoadingSnapshot] = useState(false)
  const [agentSessionId, setAgentSessionId] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [isOutputActive, setIsOutputActive] = useState(() => !isTerminalStatus(sessionStatus))
  const [lastExitAt, setLastExitAt] = useState<number | null>(() => sessionEndedAt ?? null)
  const [isLoadingOlder, setIsLoadingOlder] = useState(false)
  const [olderError, setOlderError] = useState<unknown>(null)

  // Read conversation from Zustand store (replaces useState)
  const conversation = useSessionLogStore(
    useCallback(
      (s) => s.conversations[sessionId] ?? EMPTY_CONVERSATION,
      [sessionId],
    ),
  )

  const snapshotLoadedRef = useRef(false)
  const pendingPatchesRef = useRef<Record<string, SessionPatchPayload[]>>({})
  const loadSnapshotRef = useRef<(() => Promise<boolean>) | null>(null)
  const snapshotRequestsRef = useRef<Map<string, SnapshotRequest>>(new Map())
  const snapshotRetryTimersRef = useRef<Map<string, number>>(new Map())
  const connectionEpochRef = useRef(0)
  const sessionStartedAtRef = useRef(sessionStartedAt)
  sessionStartedAtRef.current = sessionStartedAt
  const liveOutputActivityRef = useRef<{
    sessionId: string
    processingStartedAt?: number
    lastOutputAt?: number
  }>({ sessionId })

  if (liveOutputActivityRef.current.sessionId !== sessionId) {
    liveOutputActivityRef.current = { sessionId }
  }
  const currentSessionIdRef = useRef(sessionId)
  currentSessionIdRef.current = sessionId
  // Session whose latest successful snapshot was requested while it was already
  // terminal. Such a snapshot is final, so the terminal revalidation below would
  // only download the same log a second time.
  const finalSnapshotSessionRef = useRef<string | null>(null)
  const olderRequestRef = useRef<OlderPageRequest | null>(null)
  // Bumped whenever a snapshot replaces the window; an older page requested
  // before that no longer belongs to it.
  const windowGenerationRef = useRef(0)

  /** Drops the pending older-page request, if any. */
  const discardOlderRequest = useCallback(() => {
    const request = olderRequestRef.current
    if (!request) return
    olderRequestRef.current = null
    request.controller.abort()
    setIsLoadingOlder(false)
  }, [])

  /**
   * Reloads the tail without keeping the loaded older pages: a patch or an
   * older page did not fit them, so they may no longer match the server.
   */
  const reloadWithoutHistory = useCallback((requestSessionId: string) => {
    useSessionLogStore.getState().markHistoryOutdated(requestSessionId)
    if (currentSessionIdRef.current !== requestSessionId) return
    if (snapshotLoadedRef.current) {
      snapshotLoadedRef.current = false
      pendingPatchesRef.current[requestSessionId] = []
    }
    void loadSnapshotRef.current?.()
  }, [])

  const callbacksRef = useRef({ onAgentSessionId, onExit, onError })
  callbacksRef.current = { onAgentSessionId, onExit, onError }

  // Keep latest sessionStatus accessible in effect closures
  const sessionStatusRef = useRef(sessionStatus)
  sessionStatusRef.current = sessionStatus

  useEffect(() => {
    if (isTerminalStatus(sessionStatus)) {
      setIsOutputActive(false)
      setLastExitAt(sessionEndedAt ?? null)
    } else if (sessionStatus === SessionStatus.RUNNING || sessionStatus === SessionStatus.PENDING) {
      finalSnapshotSessionRef.current = null
      setIsOutputActive(true)
      setLastExitAt(null)
    } else {
      finalSnapshotSessionRef.current = null
      setLastExitAt(null)
    }
  }, [sessionId, sessionStatus, sessionEndedAt])

  // Socket event listeners & cleanup
  useEffect(() => {
    if (!sessionId) return

    const socket = socketManager.getSocket()
    const pendingPatches = pendingPatchesRef.current
    const snapshotRequests = snapshotRequestsRef.current
    const snapshotRetryTimers = snapshotRetryTimersRef.current
    setIsConnected(socket.connected)

    // Capture whether this session is active at effect creation time.
    // Updated by handleExit so cleanup knows the correct state.
    let isActive = !isTerminalStatus(sessionStatus)

    const handleConnect = () => {
      connectionEpochRef.current += 1
      setIsConnected(true)
      // Patches emitted while the socket was disconnected cannot be replayed.
      // Reconcile with the server before accepting the new live stream.
      void loadSnapshotRef.current?.()
    }
    const handleDisconnect = () => {
      connectionEpochRef.current += 1
      setIsConnected(false)
      setIsAttached(false)
      snapshotLoadedRef.current = false
      pendingPatches[sessionId] = []
      snapshotRequests.get(sessionId)?.controller.abort()
      const retryTimer = snapshotRetryTimers.get(sessionId)
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer)
        snapshotRetryTimers.delete(sessionId)
      }
    }

    let patchCount = 0
    const handlePatch = (payload: SessionPatchPayload) => {
      if (payload.sessionId !== sessionId) return

      finalSnapshotSessionRef.current = null
      setIsOutputActive(true)
      setLastExitAt(null)

      patchCount++
      if (DEBUG_LOGS) {
        const opsSummary = (payload.patch as Array<{ op: string; path: string }>)
          .map(o => `${o.op}:${o.path}`)
          .join(', ')
        console.log(
          `[useNormalizedLogs:handlePatch] t=${Date.now()} #${patchCount} sessionId=${sessionId} ops=${payload.patch.length} snapshotLoaded=${snapshotLoadedRef.current} [${opsSummary}]`,
        )
      }

      if (!snapshotLoadedRef.current) {
        pendingPatches[sessionId] = [
          ...(pendingPatches[sessionId] ?? []),
          payload,
        ]
        void loadSnapshotRef.current?.()
        return
      }

      const store = useSessionLogStore.getState()
      const outcome = store.applySessionPatch(sessionId, payload.patch as Operation[], payload.seq)
      if (!outcome.ok) {
        // Patch apply failed — store drifted from server. Reset snapshot
        // state and refetch authoritative state. Buffer subsequent patches
        // until reload completes. A window's older pages are not kept
        // (the store marked them outdated) and a pending older page is dropped.
        snapshotLoadedRef.current = false
        pendingPatches[sessionId] = []
        discardOlderRequest()
        void loadSnapshotRef.current?.()
        return
      }
      const olderRequest = olderRequestRef.current
      if (outcome.skipped.length > 0 && olderRequest?.sessionId === sessionId) {
        olderRequest.skipped.push({ seq: payload.seq, operations: outcome.skipped })
      }
      const latest = store.getConversation(sessionId)
      const persistedActivity = conversationActivity(latest, sessionStartedAtRef.current)
      if (liveOutputActivityRef.current.processingStartedAt !== persistedActivity?.processingStartedAt) {
        liveOutputActivityRef.current = {
          sessionId,
          processingStartedAt: persistedActivity?.processingStartedAt,
        }
      }
      if (patchTouchesAgentOutput(payload.patch as Operation[], latest?.entries ?? [], latest?.window?.offset)) {
        liveOutputActivityRef.current.lastOutputAt = Date.now()
      }
      setIsLoading(true)
    }

    const handleSessionId = (payload: SessionIdPayload) => {
      if (payload.sessionId !== sessionId) return
      if (DEBUG_LOGS) {
        console.log(`[useNormalizedLogs:handleSessionId] t=${Date.now()} agentSessionId=${payload.agentSessionId}`)
      }
      setAgentSessionId(payload.agentSessionId)
      callbacksRef.current.onAgentSessionId?.(payload.agentSessionId)
    }

    const handleExit = (payload: SessionExitPayload) => {
      if (payload.sessionId !== sessionId) return
      isActive = false
      setIsAttached(false)
      setIsLoading(false)
      setIsOutputActive(false)
      setLastExitAt(Date.now())
      callbacksRef.current.onExit?.(payload.exitCode)
    }

    const handleError = (payload: SessionErrorPayload) => {
      if (payload.sessionId !== sessionId) return
      callbacksRef.current.onError?.(payload.message)
    }

    socket.on('connect', handleConnect)
    socket.on('disconnect', handleDisconnect)
    socket.on(ServerEvents.SESSION_PATCH, handlePatch)
    socket.on(ServerEvents.SESSION_ID, handleSessionId)
    socket.on(ServerEvents.SESSION_EXIT, handleExit)
    socket.on(ServerEvents.SESSION_ERROR, handleError)

    setIsConnected(socket.connected)

    return () => {
      socket.off('connect', handleConnect)
      socket.off('disconnect', handleDisconnect)
      socket.off(ServerEvents.SESSION_PATCH, handlePatch)
      socket.off(ServerEvents.SESSION_ID, handleSessionId)
      socket.off(ServerEvents.SESSION_EXIT, handleExit)
      socket.off(ServerEvents.SESSION_ERROR, handleError)

      connectionEpochRef.current += 1
      snapshotRequests.get(sessionId)?.controller.abort()
      const retryTimer = snapshotRetryTimers.get(sessionId)
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer)
        snapshotRetryTimers.delete(sessionId)
      }
      snapshotLoadedRef.current = false
      pendingPatches[sessionId] = []
      discardOlderRequest()
      setOlderError(null)
      setAgentSessionId(null)
      setIsLoading(false)
      setLastExitAt(null)
      setIsAttached(false)

      if (!isActive) {
        // Terminal session: truncate to save memory
        useSessionLogStore.getState().truncateSession(sessionId)
      }
    }
  // sessionStatus intentionally excluded — captured via isActive flag inside the effect
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // Load snapshot: show cached data immediately, then reconcile with the server.
  const loadSnapshot = useCallback((): Promise<boolean> => {
    if (!sessionId) return Promise.resolve(false)
    const requestSessionId = sessionId
    const requestEpoch = connectionEpochRef.current
    const isCurrentSession = () => currentSessionIdRef.current === requestSessionId
    const existing = snapshotRequestsRef.current.get(requestSessionId)

    if (existing) {
      // A reconnect invalidates a request started for the previous connection.
      // Ordinary concurrent attach() calls share the same request unchanged.
      if (existing.epoch !== requestEpoch) {
        existing.reloadRequested = true
        existing.controller.abort()
      }
      return existing.promise
    }

    const scheduledRetry = snapshotRetryTimersRef.current.get(requestSessionId)
    if (scheduledRetry !== undefined) {
      window.clearTimeout(scheduledRetry)
      snapshotRetryTimersRef.current.delete(requestSessionId)
    }

    const controller = new AbortController()
    const request: SnapshotRequest = {
      controller,
      epoch: requestEpoch,
      promise: Promise.resolve(false),
      reloadRequested: false,
    }

    const run = async (): Promise<boolean> => {
      const store = useSessionLogStore.getState()
      const cached = store.conversations[requestSessionId]

      if (DEBUG_LOGS) {
        console.log(`[useNormalizedLogs:loadSnapshot] t=${Date.now()} sessionId=${requestSessionId} start epoch=${request.epoch}`)
      }

      if (cached && cached.entries.length > 0) {
        if (DEBUG_LOGS) {
          console.log(`[useNormalizedLogs:loadSnapshot] using cached session, entries=${cached.entries.length} seq=${conversationSeq(cached)} truncated=${cached.isTruncated === true}`)
        }
        store.touchAccess(requestSessionId)
        if (isCurrentSession()) {
          setIsLoading(shouldShowOutputCursor(sessionStatusRef.current))
        }
      }

      if (isCurrentSession()) {
        snapshotLoadedRef.current = false
        setIsAttached(false)
      }

      const hasStaleData = cached && cached.entries.length > 0
      if (isCurrentSession()) {
        setIsLoadingSnapshot(!hasStaleData)
      }

      for (let attempt = 0; attempt <= SNAPSHOT_RETRY_DELAYS_MS.length; attempt += 1) {
        const socket = socketManager.getSocket()
        if (
          controller.signal.aborted ||
          !socket.connected ||
          !isCurrentSession() ||
          request.epoch !== connectionEpochRef.current
        ) {
          return false
        }

        // The next authoritative snapshot includes every patch received before
        // this request. Only patches racing with this request need buffering.
        pendingPatchesRef.current[requestSessionId] = []
        const requestedAfterEnd = isTerminalStatus(sessionStatusRef.current)

        try {
          // The light view leaves long tool outputs out (`contentOmitted`); the
          // log view loads them per entry when the user expands one. It also
          // starts with the end of the conversation: older pages load on scroll.
          const serverSnapshot = logView === 'light'
            ? normalizeWindowResponse(
              await apiClient.get<SessionLogWindowResponse>(
                `/sessions/${requestSessionId}/logs/window`,
                { cache: 'no-store', signal: controller.signal, params: { tail: String(LOG_WINDOW_PAGE_SIZE) } },
              ),
            )
            : normalizeServerConversation(
              await apiClient.get<NormalizedConversation>(
                `/sessions/${requestSessionId}/logs`,
                { cache: 'no-store', signal: controller.signal, params: { view: logView } },
              ),
            )

          if (
            controller.signal.aborted ||
            !socket.connected ||
            !isCurrentSession() ||
            request.epoch !== connectionEpochRef.current
          ) {
            request.reloadRequested = socket.connected && isCurrentSession()
            return false
          }

          if (DEBUG_LOGS) {
            console.log(
              `[useNormalizedLogs:loadSnapshot] t=${Date.now()} sessionId=${requestSessionId} fetched entries=${serverSnapshot.entries.length} seq=${conversationSeq(serverSnapshot)} epoch=${request.epoch}`,
            )
          }

          const buffered = pendingPatchesRef.current[requestSessionId] ?? []
          pendingPatchesRef.current[requestSessionId] = []
          // A fresh tail keeps the older pages already loaded when they join up
          // (reconnect, end-of-turn revalidation, returning to the task), so
          // buffered patches below the tail still reach them. Whole documents
          // and outdated windows come back unchanged.
          let state: NormalizedConversation = mergeFreshTail(
            store.getConversation(requestSessionId),
            serverSnapshot,
          )
          const snapshotSeq = conversationSeq(serverSnapshot)
          let highestSeq = snapshotSeq

          for (const p of buffered) {
            if (typeof p.seq === 'number') {
              if (p.seq <= highestSeq) continue
              if (p.seq !== highestSeq + 1) {
                throw new Error(
                  `Buffered patch sequence gap: expected ${highestSeq + 1}, received ${p.seq}`,
                )
              }
            }
            // Replay through the same structural-sharing implementation the
            // live path uses, so a buffered batch can never produce a state the
            // live path would have rejected. A rejected batch throws into the
            // retry/reload branch below, like the sequence-gap case; the
            // retry then does not keep a window's older pages.
            const applied = applyWindowPatch(state, p.patch as Operation[])
            if (!applied.ok) {
              store.markHistoryOutdated(requestSessionId)
              throw new Error(
                `Buffered conversation patch rejected (${applied.kind}): ${applied.reason}`,
              )
            }
            state = applied.conversation
            if (typeof p.seq === 'number' && p.seq > highestSeq) highestSeq = p.seq
          }

          state = {
            ...state,
            seq: highestSeq,
            isTruncated: false,
          }

          const loaded = state
          const persistedActivity = conversationActivity(loaded, sessionStartedAtRef.current)
          liveOutputActivityRef.current = {
            sessionId: requestSessionId,
            processingStartedAt: persistedActivity?.processingStartedAt,
            lastOutputAt: buffered.some((payload) => (
              patchTouchesAgentOutput(payload.patch as Operation[], loaded.entries, loaded.window?.offset)
            ))
              ? Date.now()
              : undefined,
          }

          const latestCached = store.getConversation(requestSessionId)
          if (
            buffered.length > 0 ||
            shouldReplaceConversationWithSnapshot(latestCached, state)
          ) {
            store.setConversation(requestSessionId, state)
            // An older page requested for the replaced window is dropped.
            windowGenerationRef.current += 1
            discardOlderRequest()
          } else {
            store.touchAccess(requestSessionId)
          }

          if (isCurrentSession()) {
            finalSnapshotSessionRef.current = requestedAfterEnd && buffered.length === 0
              ? requestSessionId
              : null
            snapshotLoadedRef.current = true
            setIsAttached(true)
            const latest = useSessionLogStore.getState().getConversation(requestSessionId)
            if (latest && latest.entries.length > 0) {
              setIsLoading(shouldShowOutputCursor(sessionStatusRef.current))
            }
          }
          return true
        } catch (error) {
          if (controller.signal.aborted || isAbortError(error)) return false
          if (
            !isCurrentSession() ||
            request.epoch !== connectionEpochRef.current ||
            !socket.connected
          ) {
            request.reloadRequested = socket.connected && isCurrentSession()
            return false
          }

          console.error('[useNormalizedLogs:loadSnapshot] Failed to reconcile snapshot:', error)
          pendingPatchesRef.current[requestSessionId] = []
          snapshotLoadedRef.current = false
          setIsAttached(false)
          setIsLoading(false)

          if (!isRetryableSnapshotError(error)) return false
          const retryDelay = SNAPSHOT_RETRY_DELAYS_MS[attempt]
          if (retryDelay === undefined) {
            const retryEpoch = request.epoch
            const timer = window.setTimeout(() => {
              snapshotRetryTimersRef.current.delete(requestSessionId)
              if (
                currentSessionIdRef.current === requestSessionId &&
                connectionEpochRef.current === retryEpoch &&
                socketManager.getSocket().connected
              ) {
                void loadSnapshotRef.current?.()
              }
            }, SNAPSHOT_BACKGROUND_RETRY_MS)
            snapshotRetryTimersRef.current.set(requestSessionId, timer)
            return false
          }

          const shouldRetry = await waitForRetry(retryDelay, controller.signal)
          if (!shouldRetry) return false
        }
      }

      return false
    }

    const promise = run().finally(() => {
      if (snapshotRequestsRef.current.get(requestSessionId) === request) {
        snapshotRequestsRef.current.delete(requestSessionId)
      }
      if (
        request.reloadRequested &&
        currentSessionIdRef.current === requestSessionId &&
        socketManager.getSocket().connected
      ) {
        queueMicrotask(() => {
          void loadSnapshotRef.current?.()
        })
      }
      if (currentSessionIdRef.current === requestSessionId) {
        setIsLoadingSnapshot(false)
      }
    })
    request.promise = promise
    snapshotRequestsRef.current.set(requestSessionId, request)
    return promise
  }, [sessionId, logView, discardOlderRequest])

  loadSnapshotRef.current = loadSnapshot

  // Loads the page that ends where the window starts and puts it in front.
  const loadOlder = useCallback(() => {
    if (logView !== 'light' || !sessionId || olderRequestRef.current) return
    const requestSessionId = sessionId
    const conversation = useSessionLogStore.getState().getConversation(requestSessionId)
    const window = conversation?.window
    // An outdated window is about to be replaced; its older pages do not matter.
    if (!window?.hasOlder || window.offset <= 0 || conversation?.historyOutdated) return

    const request: OlderPageRequest = {
      sessionId: requestSessionId,
      generation: windowGenerationRef.current,
      offset: window.offset,
      controller: new AbortController(),
      skipped: [],
    }
    olderRequestRef.current = request
    setIsLoadingOlder(true)
    setOlderError(null)

    apiClient.get<SessionLogWindowResponse>(
      `/sessions/${requestSessionId}/logs/window`,
      {
        cache: 'no-store',
        signal: request.controller.signal,
        params: { before: String(request.offset), limit: String(LOG_WINDOW_PAGE_SIZE) },
      },
    ).then((response) => {
      if (olderRequestRef.current !== request) return
      olderRequestRef.current = null
      setIsLoadingOlder(false)
      if (
        windowGenerationRef.current !== request.generation ||
        currentSessionIdRef.current !== requestSessionId
      ) {
        return
      }
      const store = useSessionLogStore.getState()
      // Another view of the same session may have loaded this page already.
      if (store.getConversation(requestSessionId)?.window?.offset !== request.offset) return
      const page = normalizeWindowResponse(response)
      if (!store.prependOlderPage(requestSessionId, page)) {
        // The server's history does not end where this window starts.
        reloadWithoutHistory(requestSessionId)
        return
      }
      const pageSeq = conversationSeq(page)
      for (const batch of request.skipped) {
        if (typeof batch.seq === 'number' && batch.seq <= pageSeq) continue
        // Translated against the new offset; without a seq, so the stored seq stays.
        if (!store.applySessionPatch(requestSessionId, batch.operations).ok) {
          reloadWithoutHistory(requestSessionId)
          return
        }
      }
    }).catch((error: unknown) => {
      if (olderRequestRef.current !== request) return
      olderRequestRef.current = null
      setIsLoadingOlder(false)
      if (isAbortError(error)) return
      console.error('[useNormalizedLogs:loadOlder] Failed to load older log entries:', error)
      setOlderError(error ?? new Error('Failed to load older log entries'))
    })
  }, [logView, sessionId, reloadWithoutHistory])

  const attach = useCallback((): Promise<boolean> => {
    return new Promise((resolve) => {
      const socket = socketManager.getSocket()

      if (DEBUG_LOGS) {
        console.log(`[useNormalizedLogs:attach] t=${Date.now()} sessionId=${sessionId} connected=${socket.connected} snapshotLoaded=${snapshotLoadedRef.current}`)
      }

      if (!socket.connected) {
        resolve(false)
        return
      }

      if (snapshotLoadedRef.current) {
        const cached = useSessionLogStore.getState().getConversation(sessionId)
        const shouldRevalidate = isTerminalStatus(sessionStatusRef.current) || cached?.isTruncated === true
        if (!shouldRevalidate) {
          if (DEBUG_LOGS) {
            console.log(`[useNormalizedLogs:attach] skipping loadSnapshot — already have live state`)
          }
          resolve(true)
          return
        }
      }

      loadSnapshot().then(resolve)
    })
  }, [sessionId, loadSnapshot])

  // A live-to-terminal transition re-reads the final snapshot once, in case the
  // last patches were missed. A snapshot requested after the end is already final.
  useEffect(() => {
    if (!sessionId || !isTerminalStatus(sessionStatus)) return
    const timer = window.setTimeout(() => {
      if (finalSnapshotSessionRef.current === sessionId) return
      loadSnapshotRef.current?.()
    }, TERMINAL_REVALIDATE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [sessionId, sessionStatus])

  const sendInput = useCallback((data: string) => {
    const socket = socketManager.getSocket()
    socket.emit(ClientEvents.INPUT, { sessionId, data })
  }, [sessionId])

  const clearLogs = useCallback(() => {
    useSessionLogStore.getState().removeSession(sessionId)
    discardOlderRequest()
    setOlderError(null)
    setAgentSessionId(null)
    setIsLoading(false)
    setIsOutputActive(false)
    setLastExitAt(null)
    setIsAttached(false)
    snapshotLoadedRef.current = false
    pendingPatchesRef.current[sessionId] = []
  }, [sessionId, discardOlderRequest])

  const head = conversation.window?.head ?? null
  const logs = useMemo(() => {
    // A window that starts inside a turn shows that turn's user message first.
    const result = normalizedEntriesToLogEntries(head ? [head.entry, ...conversation.entries] : conversation.entries)
    if (isLoading && isAttached) {
      const persistedActivity = getPersistedCursorActivity(conversation.entries, sessionStartedAt, head?.entry)
      const liveActivity = liveOutputActivityRef.current
      const isCurrentProcessingCycle = liveActivity.sessionId === sessionId
        && liveActivity.processingStartedAt === persistedActivity?.processingStartedAt
      const lastOutputAt = isCurrentProcessingCycle && liveActivity.lastOutputAt
        ? Math.max(liveActivity.lastOutputAt, persistedActivity?.lastOutputAt ?? 0)
        : persistedActivity?.lastOutputAt

      result.push(createCursorEntry({
        processingStartedAt: persistedActivity?.processingStartedAt,
        lastOutputAt,
      }))
    }
    return result
  }, [conversation.entries, head, isLoading, isAttached, sessionId, sessionStartedAt])

  const hasWindow = conversation.window !== undefined
  const hasOlder = conversation.window?.hasOlder ?? false
  const windowOffset = conversation.window?.offset ?? 0
  const firstLoadedAt = (head?.entry ?? conversation.entries[0])?.timestamp
  const hasOlderError = olderError !== null
  const olderHistory = useMemo<OlderLogHistory | undefined>(() => (hasWindow
    ? {
      hasOlder,
      isLoading: isLoadingOlder,
      error: hasOlderError,
      load: loadOlder,
      offset: windowOffset,
      firstLoadedAt,
    }
    : undefined
  ), [firstLoadedAt, hasOlder, hasOlderError, hasWindow, isLoadingOlder, loadOlder, windowOffset])

  return {
    isConnected,
    isAttached,
    isLoadingSnapshot: isLoadingSnapshot && conversation.entries.length === 0,
    isOutputActive,
    lastExitAt,
    logs,
    entries: conversation.entries,
    agentSessionId,
    attach,
    sendInput,
    clearLogs,
    hasOlder,
    isLoadingOlder,
    olderError,
    loadOlder,
    summary: conversation.summary ?? null,
    olderHistory,
  }
}
