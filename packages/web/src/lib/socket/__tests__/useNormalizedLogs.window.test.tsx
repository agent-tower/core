// @vitest-environment happy-dom
import { act, useEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NormalizedEntry, SessionLogWindowResponse } from '@agent-tower/shared/log-adapter'
import { useSessionLogStore } from '@/stores/session-log-store'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { socket, apiGet } = vi.hoisted(() => {
  const handlers = new Map<string, Set<(payload?: unknown) => void>>()
  return {
    apiGet: vi.fn(),
    socket: {
      connected: true,
      on: vi.fn((event: string, handler: (payload?: unknown) => void) => {
        const listeners = handlers.get(event) ?? new Set()
        listeners.add(handler)
        handlers.set(event, listeners)
      }),
      off: vi.fn((event: string, handler: (payload?: unknown) => void) => {
        handlers.get(event)?.delete(handler)
      }),
      emit: vi.fn(),
      dispatch(event: string, payload?: unknown) {
        for (const handler of handlers.get(event) ?? []) handler(payload)
      },
      reset() {
        handlers.clear()
        this.connected = true
      },
    },
  }
})

vi.mock('../manager', () => ({
  socketManager: {
    getSocket: () => socket,
    isConnected: () => socket.connected,
  },
}))

vi.mock('../../api-client', () => ({
  apiClient: { get: apiGet },
}))

import { useNormalizedLogs } from '../hooks/useNormalizedLogs'

const TAIL = { tail: '300' }

function message(id: string, content = id, timestamp = 1_000): NormalizedEntry {
  return { id, entryType: 'assistant_message', content, timestamp }
}

function user(id: string, timestamp = 1_000): NormalizedEntry {
  return { id, entryType: 'user_message', content: `question ${id}`, timestamp }
}

function windowAnswer(
  entries: NormalizedEntry[],
  offset: number,
  options: { seq?: number; total?: number; head?: { index: number; entry: NormalizedEntry } | null } = {},
): SessionLogWindowResponse {
  return {
    seq: options.seq ?? 1,
    entries,
    window: {
      offset,
      total: options.total ?? offset + entries.length,
      hasOlder: offset > 0,
      head: options.head ?? null,
    },
    summary: { todos: null, tokenUsage: null },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

async function flush() {
  await act(async () => {
    for (let step = 0; step < 5; step += 1) await Promise.resolve()
  })
}

describe('useNormalizedLogs with log windows', () => {
  let root: Root
  let container: HTMLDivElement
  let latest: ReturnType<typeof useNormalizedLogs>

  function Harness({
    sessionId = 'session-1',
    sessionStatus = 'RUNNING',
    logView = 'light',
  }: {
    sessionId?: string
    sessionStatus?: string
    logView?: 'light' | 'full'
  }) {
    const result = useNormalizedLogs({ sessionId, sessionStatus, logView })
    useEffect(() => {
      latest = result
    }, [result])
    return null
  }

  const contents = () => latest.entries.map((entry) => entry.content)
  const stored = (sessionId = 'session-1') => useSessionLogStore.getState().getConversation(sessionId)
  const calls = () => apiGet.mock.calls.map(([url, options]) => ({ url, params: options?.params }))

  async function open(answer: SessionLogWindowResponse, props: Parameters<typeof Harness>[0] = {}) {
    apiGet.mockResolvedValueOnce(answer)
    await act(async () => { root.render(<Harness {...props} />) })
    await act(async () => { await latest.attach() })
  }

  /** Loads one older page through the hook, as the log view does near the top. */
  async function loadOlderPage(answer: SessionLogWindowResponse) {
    apiGet.mockResolvedValueOnce(answer)
    await act(async () => { latest.loadOlder() })
    await flush()
  }

  async function reconnect() {
    await act(async () => {
      socket.connected = false
      socket.dispatch('disconnect')
    })
    await act(async () => {
      socket.connected = true
      socket.dispatch('connect')
    })
    await flush()
  }

  beforeEach(() => {
    socket.reset()
    apiGet.mockReset()
    useSessionLogStore.getState().clear()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('opens with the tail window and exposes its older history', async () => {
    await open(windowAnswer([user('u300'), message('a', 'answer')], 300, { total: 302 }))

    expect(calls()).toEqual([{ url: '/sessions/session-1/logs/window', params: TAIL }])
    expect(contents()).toEqual(['question u300', 'answer'])
    expect(latest.hasOlder).toBe(true)
    expect(latest.isLoadingOlder).toBe(false)
    expect(latest.olderError).toBeNull()
    expect(latest.olderHistory).toMatchObject({ hasOlder: true, isLoading: false, error: false, offset: 300, firstLoadedAt: 1_000 })
  })

  it('applies live patches at absolute indices and skips changes below the window', async () => {
    await open(windowAnswer([user('u300'), message('a', 'partial')], 300))

    await act(async () => {
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 2, patch: [{ op: 'replace', path: '/entries/301/content', value: 'complete' }] })
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 3, patch: [{ op: 'add', path: '/entries/302', value: message('b', 'appended') }] })
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 4, patch: [{ op: 'replace', path: '/entries/12/content', value: 'not loaded' }] })
    })

    expect(contents()).toEqual(['question u300', 'complete', 'appended'])
    expect(stored()?.window).toMatchObject({ offset: 300, total: 303 })
    expect(stored()?.seq).toBe(4)
    expect(apiGet).toHaveBeenCalledTimes(1)
  })

  it('replays patches that race with the first window load', async () => {
    const tail = deferred<SessionLogWindowResponse>()
    apiGet.mockImplementationOnce(() => tail.promise)
    await act(async () => { root.render(<Harness />) })
    act(() => { void latest.attach() })

    await act(async () => {
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 2, patch: [{ op: 'add', path: '/entries/302', value: message('b', 'raced') }] })
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 3, patch: [{ op: 'replace', path: '/entries/7/content', value: 'below' }] })
      tail.resolve(windowAnswer([user('u300'), message('a')], 300))
    })
    await flush()

    expect(contents()).toEqual(['question u300', 'a', 'raced'])
    expect(stored()?.seq).toBe(3)
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(latest.isAttached).toBe(true)
  })

  it('prepends an older page and replays the skipped ops that are newer than it', async () => {
    await open(windowAnswer([user('u300'), message('a301')], 300, { seq: 5 }))
    const page = deferred<SessionLogWindowResponse>()
    apiGet.mockImplementationOnce(() => page.promise)
    act(() => { latest.loadOlder() })
    expect(latest.isLoadingOlder).toBe(true)
    // One request at a time.
    act(() => { latest.loadOlder() })
    expect(apiGet).toHaveBeenCalledTimes(2)
    expect(calls()[1]).toEqual({ url: '/sessions/session-1/logs/window', params: { before: '300', limit: '300' } })

    await act(async () => {
      // Already part of the page (seq 6 <= page seq 6): not replayed.
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 6, patch: [{ op: 'replace', path: '/entries/299/content', value: 'stale' }] })
      // Newer than the page: replayed once the page is in front.
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 7, patch: [{ op: 'replace', path: '/entries/298/content', value: 'replayed' }] })
      page.resolve(windowAnswer([user('u297'), message('b298', 'page'), message('c299', 'from page')], 297, { seq: 6, total: 302 }))
    })
    await flush()

    expect(contents()).toEqual(['question u297', 'replayed', 'from page', 'question u300', 'a301'])
    expect(stored()?.window).toMatchObject({ offset: 297, hasOlder: true })
    expect(stored()?.seq).toBe(7)
    expect(latest.isLoadingOlder).toBe(false)
    expect(latest.olderHistory?.offset).toBe(297)
    expect(apiGet).toHaveBeenCalledTimes(2)
  })

  it('reloads the tail without keeping history when a page does not end at the window', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await open(windowAnswer([user('u300'), message('a301')], 300))
    // This page ends at 292, not at the window's 300.
    apiGet.mockResolvedValueOnce(windowAnswer([user('u290'), message('x')], 290))
    // The reload answer touches the cached window and would normally be joined.
    apiGet.mockResolvedValueOnce(windowAnswer([message('a301'), message('b302')], 301, { seq: 2 }))

    await act(async () => { latest.loadOlder() })
    await flush()

    expect(consoleWarn).toHaveBeenCalledWith('[sessionLogStore] older log page rejected:', expect.any(String))
    expect(calls().map((call) => call.params)).toEqual([TAIL, { before: '300', limit: '300' }, TAIL])
    expect(stored()?.window).toMatchObject({ offset: 301 })
    expect(contents()).toEqual(['a301', 'b302'])
    expect(stored()?.historyOutdated).toBeUndefined()
  })

  it('reloads without keeping history when a skipped op cannot be replayed', async () => {
    await open(windowAnswer([user('u300'), message('a301')], 300, { seq: 1 }))
    const page = deferred<SessionLogWindowResponse>()
    apiGet.mockImplementationOnce(() => page.promise)
    apiGet.mockResolvedValueOnce(windowAnswer([user('u300'), message('a301'), message('c302')], 300, { seq: 3 }))
    act(() => { latest.loadOlder() })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    await act(async () => {
      // The page has no metadata on 299, so its status cannot be replaced.
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 2, patch: [{ op: 'replace', path: '/entries/299/metadata/status', value: 'success' }] })
      page.resolve(windowAnswer([user('u298'), message('b299')], 298, { seq: 1 }))
    })
    await flush()

    expect(consoleError).toHaveBeenCalledWith('[sessionLogStore] applyPatch failed:', expect.any(String))
    expect(calls().map((call) => call.params)).toEqual([TAIL, { before: '300', limit: '300' }, TAIL])
    // The fresh tail starts after the prepended page; it is not joined to it.
    expect(stored()?.window).toMatchObject({ offset: 300, hasOlder: true })
    expect(contents()).toEqual(['question u300', 'a301', 'c302'])
  })

  it('keeps the loaded older pages when a reconnect reloads the tail', async () => {
    await open(windowAnswer([user('u300'), message('a301')], 300))
    await loadOlderPage(windowAnswer([user('u297'), message('b298'), message('c299')], 297))
    apiGet.mockResolvedValueOnce(windowAnswer([user('u300'), message('a301'), message('d302', 'missed')], 300, { seq: 2 }))

    await reconnect()

    expect(calls().map((call) => call.params)).toEqual([TAIL, { before: '300', limit: '300' }, TAIL])
    expect(contents()).toEqual(['question u297', 'b298', 'c299', 'question u300', 'a301', 'missed'])
    expect(stored()?.window).toMatchObject({ offset: 297, total: 303, hasOlder: true })
    expect(latest.isAttached).toBe(true)
  })

  it('keeps the loaded older pages through the end-of-turn revalidation', async () => {
    vi.useFakeTimers()
    await open(windowAnswer([user('u300'), message('a301', 'partial')], 300))
    await loadOlderPage(windowAnswer([user('u298'), message('b299')], 298))
    expect(stored()?.window?.offset).toBe(298)
    apiGet.mockResolvedValueOnce(windowAnswer([user('u300'), message('a301', 'final')], 300, { seq: 2 }))

    await act(async () => { root.render(<Harness sessionStatus="COMPLETED" />) })
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })

    expect(calls().map((call) => call.params)).toEqual([TAIL, { before: '300', limit: '300' }, TAIL])
    expect(contents()).toEqual(['question u298', 'b299', 'question u300', 'final'])
    expect(stored()?.window?.offset).toBe(298)
  })

  it('drops the older pages after replace /entries', async () => {
    await open(windowAnswer([user('u300'), message('a301')], 300))
    await loadOlderPage(windowAnswer([user('u297'), message('b298'), message('c299')], 297))
    apiGet.mockResolvedValueOnce(windowAnswer([user('u300'), message('a301', 'reloaded')], 300, { seq: 2 }))

    await act(async () => {
      socket.dispatch('session:patch', {
        sessionId: 'session-1',
        seq: 2,
        patch: [{ op: 'replace', path: '/entries', value: [user('u0'), message('full history')] }],
      })
    })
    await flush()

    expect(calls().map((call) => call.params)).toEqual([TAIL, { before: '300', limit: '300' }, TAIL])
    expect(contents()).toEqual(['question u300', 'reloaded'])
    expect(stored()?.window).toMatchObject({ offset: 300, hasOlder: true })
    expect(latest.olderHistory?.offset).toBe(300)
  })

  it('discards a pending older page when the tail is reloaded or the session switches', async () => {
    await open(windowAnswer([user('u300'), message('a301')], 300))
    const page = deferred<SessionLogWindowResponse>()
    apiGet.mockImplementationOnce(() => page.promise)
    act(() => { latest.loadOlder() })
    apiGet.mockResolvedValueOnce(windowAnswer([user('u300'), message('a301'), message('b302')], 300, { seq: 2 }))

    await reconnect()
    expect(latest.isLoadingOlder).toBe(false)
    expect(apiGet.mock.calls[1][1].signal.aborted).toBe(true)
    await act(async () => { page.resolve(windowAnswer([user('u297'), message('x')], 298)) })
    await flush()
    expect(stored()?.window?.offset).toBe(300)

    // A page still loading when the view switches sessions is dropped too.
    const second = deferred<SessionLogWindowResponse>()
    apiGet.mockImplementationOnce(() => second.promise)
    act(() => { latest.loadOlder() })
    apiGet.mockResolvedValueOnce(windowAnswer([user('other')], 0))
    await act(async () => { root.render(<Harness sessionId="session-2" />) })
    await act(async () => { await latest.attach() })
    await act(async () => { second.resolve(windowAnswer([user('u297'), message('x')], 298)) })
    await flush()

    expect(apiGet.mock.calls[3][1].signal.aborted).toBe(true)
    expect(stored('session-1')?.window?.offset).toBe(300)
    expect(latest.isLoadingOlder).toBe(false)
    expect(latest.hasOlder).toBe(false)
  })

  it('reports a failed older page and leaves the retry to the caller', async () => {
    vi.useFakeTimers()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    await open(windowAnswer([user('u300'), message('a301')], 300))
    apiGet.mockRejectedValueOnce(new TypeError('network down'))

    await act(async () => { latest.loadOlder() })
    await flush()
    expect(latest.isLoadingOlder).toBe(false)
    expect(latest.olderError).toBeInstanceOf(TypeError)
    expect(latest.olderHistory?.error).toBe(true)
    expect(consoleError).toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(apiGet).toHaveBeenCalledTimes(2)

    await loadOlderPage(windowAnswer([user('u298'), message('b299')], 298))
    expect(latest.olderError).toBeNull()
    expect(contents()).toEqual(['question u298', 'b299', 'question u300', 'a301'])
  })

  it('shows the head of a long turn and uses it for the activity cursor', async () => {
    const turnStart = 5_000
    await open(windowAnswer(
      [message('step-1', 'step', turnStart + 1_000), message('step-2', 'still working', turnStart + 2_000)],
      2_500,
      { head: { index: 0, entry: user('u0', turnStart) } },
    ))

    expect(latest.logs[0]).toMatchObject({ id: 'u0', content: 'question u0' })
    expect(latest.entries.map((entry) => entry.id)).toEqual(['step-1', 'step-2'])
    expect(latest.logs.at(-1)?.cursorActivity).toEqual({ processingStartedAt: turnStart, lastOutputAt: turnStart + 2_000 })
    expect(latest.olderHistory?.firstLoadedAt).toBe(turnStart)
  })

  it('keeps the full view a whole document without older history', async () => {
    apiGet.mockResolvedValueOnce({ entries: [message('one', 'whole')], seq: 1 })
    await act(async () => { root.render(<Harness logView="full" />) })
    await act(async () => { await latest.attach() })

    expect(calls()).toEqual([{ url: '/sessions/session-1/logs', params: { view: 'full' } }])
    expect(stored()?.window).toBeUndefined()
    expect(latest.olderHistory).toBeUndefined()
    expect(latest.hasOlder).toBe(false)
    act(() => { latest.loadOlder() })
    expect(apiGet).toHaveBeenCalledTimes(1)

    // replace /entries still applies in place to a whole document.
    await act(async () => {
      socket.dispatch('session:patch', { sessionId: 'session-1', seq: 2, patch: [{ op: 'replace', path: '/entries', value: [message('x', 'merged history')] }] })
    })
    expect(contents()).toEqual(['merged history'])
    expect(apiGet).toHaveBeenCalledTimes(1)
  })
})
