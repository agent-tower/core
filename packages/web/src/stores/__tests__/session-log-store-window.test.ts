import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NormalizedEntry } from '@agent-tower/shared/log-adapter'
import {
  shouldReplaceConversationWithSnapshot,
  useSessionLogStore,
  type NormalizedConversation,
} from '../session-log-store'
import { mergeFreshTail } from '../conversation-window'

function entry(id: string, content = id): NormalizedEntry {
  return { id, timestamp: 0, entryType: 'assistant_message', content }
}

function user(id: string): NormalizedEntry {
  return { id, timestamp: 0, entryType: 'user_message', content: `question ${id}` }
}

function windowOf(
  entries: NormalizedEntry[],
  offset: number,
  options: { head?: { index: number; entry: NormalizedEntry } | null; seq?: number; total?: number } = {},
): NormalizedConversation {
  return {
    entries,
    seq: options.seq ?? 1,
    window: { offset, total: options.total ?? offset + entries.length, hasOlder: offset > 0, head: options.head ?? null },
    summary: { todos: null, tokenUsage: null },
  }
}

const store = () => useSessionLogStore.getState()

beforeEach(() => {
  store().clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('session log store with log windows', () => {
  it('stores a window and applies live patches at absolute indices', () => {
    store().setConversation('s1', windowOf([user('u'), entry('a', 'partial')], 300))

    const outcome = store().applySessionPatch('s1', [
      { op: 'replace', path: '/entries/301/content', value: 'complete' },
      { op: 'add', path: '/entries/302', value: entry('b') },
    ], 2)

    expect(outcome).toEqual({ ok: true, skipped: [] })
    const stored = store().getConversation('s1')
    expect(stored?.entries.map((item) => item.content)).toEqual(['question u', 'complete', 'b'])
    expect(stored?.window).toMatchObject({ offset: 300, total: 303 })
    expect(stored?.seq).toBe(2)
    expect(Object.isFrozen(stored)).toBe(true)
    expect(Object.isFrozen(stored?.window)).toBe(true)
  })

  it('reports the ops it skipped below the window and still advances seq', () => {
    store().setConversation('s1', windowOf([user('u')], 300))
    const below = { op: 'replace' as const, path: '/entries/12/metadata/status', value: 'success' }

    expect(store().applySessionPatch('s1', [below], 5)).toEqual({ ok: true, skipped: [below] })
    expect(store().getConversation('s1')?.seq).toBe(5)
    // The boolean API keeps its contract.
    expect(store().applyPatch('s1', [below], 6)).toBe(true)
  })

  it('marks the window outdated when a patch forces a reload, so its pages are not kept', () => {
    const cached = windowOf([user('u0'), entry('a'), user('u1'), entry('b')], 100)
    store().setConversation('s1', cached)
    const before = store().getConversation('s1')

    const outcome = store().applySessionPatch('s1', [{ op: 'replace', path: '/entries', value: [entry('x')] }], 2)

    expect(outcome).toMatchObject({ ok: false, kind: 'reload' })
    const stored = store().getConversation('s1')
    expect(stored?.historyOutdated).toBe(true)
    // Nothing of the batch was applied.
    expect(stored?.entries).toBe(before?.entries)
    expect(stored?.seq).toBe(1)
    // The next fresh tail replaces the window instead of joining it.
    const fresh = windowOf([user('u1'), entry('b')], 102, { seq: 3 })
    expect(mergeFreshTail(stored, fresh)).toBe(fresh)
    expect(shouldReplaceConversationWithSnapshot(stored, fresh)).toBe(true)
  })

  it('keeps the older pages when a contiguous fresh tail arrives', () => {
    const cached = windowOf([user('u0'), entry('a'), user('u1'), entry('b')], 100)
    store().setConversation('s1', cached)
    const fresh = windowOf([user('u1'), entry('b'), entry('c')], 102, { seq: 4 })

    const merged = mergeFreshTail(store().getConversation('s1'), fresh)
    expect(shouldReplaceConversationWithSnapshot(store().getConversation('s1'), merged)).toBe(true)
    store().setConversation('s1', merged)

    expect(store().getConversation('s1')?.entries.map((item) => item.id)).toEqual(['u0', 'a', 'u1', 'b', 'c'])
    expect(store().getConversation('s1')?.window).toMatchObject({ offset: 100, total: 105, hasOlder: true })
  })

  it('prepends an older page with a head and then the page that reaches the beginning', () => {
    store().setConversation('s1', windowOf([entry('t3'), entry('t4')], 3000, { head: { index: 0, entry: user('u0') } }))

    const page = windowOf([entry('t1'), entry('t2')], 2998, { head: { index: 0, entry: user('u0') } })
    expect(store().prependOlderPage('s1', page)).toBe(true)
    expect(store().getConversation('s1')?.window).toMatchObject({ offset: 2998, hasOlder: true, head: { index: 0 } })

    expect(store().prependOlderPage('s1', windowOf([user('u0'), entry('t0')], 2996))).toBe(true)
    const stored = store().getConversation('s1')
    expect(stored?.entries.map((item) => item.id)).toEqual(['u0', 't0', 't1', 't2', 't3', 't4'])
    expect(stored?.window).toMatchObject({ offset: 2996, hasOlder: true, head: null })
    expect(Object.isFrozen(stored?.entries[0])).toBe(true)
  })

  it('leaves the window unchanged when a page does not end at its offset', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const cached = windowOf([user('u1')], 10)
    store().setConversation('s1', cached)
    const before = store().getConversation('s1')

    expect(store().prependOlderPage('s1', windowOf([user('u0')], 5))).toBe(false)
    expect(store().getConversation('s1')).toBe(before)
    expect(store().prependOlderPage('missing', windowOf([user('u0')], 5))).toBe(false)
  })

  it('truncates a window at a turn start and keeps whole documents as before', () => {
    const entries: NormalizedEntry[] = []
    for (let turn = 0; turn < 120; turn += 1) {
      entries.push(user(`u${turn}`))
      for (let step = 0; step < 9; step += 1) entries.push(entry(`e${turn}-${step}`))
    }
    store().setConversation('window', windowOf(entries, 2000, { head: { index: 1990, entry: user('h') } }))
    store().setConversation('whole', { entries, seq: 1 })

    store().truncateSession('window')
    store().truncateSession('whole')

    const truncatedWindow = store().getConversation('window')
    // 1,200 entries: the cut starts at 700, which is the user message of turn 70.
    expect(truncatedWindow?.entries).toHaveLength(500)
    expect(truncatedWindow?.entries[0].id).toBe('u70')
    expect(truncatedWindow?.window).toEqual({ offset: 2700, total: 3200, hasOlder: true, head: null })
    expect(truncatedWindow?.isTruncated).toBe(false)
    expect(Object.isFrozen(truncatedWindow?.window)).toBe(true)

    const truncatedWhole = store().getConversation('whole')
    expect(truncatedWhole?.entries).toHaveLength(500)
    expect(truncatedWhole?.isTruncated).toBe(true)
    expect(truncatedWhole?.window).toBeUndefined()
  })

  it('keeps a window without a turn start in its last entries as it is', () => {
    const entries = [user('u0'), ...Array.from({ length: 700 }, (_, index) => entry(`e${index}`))]
    store().setConversation('s1', windowOf(entries, 10))
    const before = store().getConversation('s1')

    store().truncateSession('s1')

    expect(store().getConversation('s1')).toBe(before)
  })

  it('marks a window outdated on request and leaves whole documents alone', () => {
    store().setConversation('window', windowOf([user('u')], 10))
    store().setConversation('whole', { entries: [user('u')], seq: 1 })
    const whole = store().getConversation('whole')

    store().markHistoryOutdated('window')
    store().markHistoryOutdated('whole')

    expect(store().getConversation('window')?.historyOutdated).toBe(true)
    expect(store().getConversation('whole')).toBe(whole)
  })
})

describe('shouldReplaceConversationWithSnapshot with windows', () => {
  it('compares where windows end, not how many entries they hold', () => {
    // Three pages loaded (900 entries) against a fresh 300-entry tail of the same log.
    const cached = windowOf(Array.from({ length: 900 }, (_, index) => entry(`e${index}`)), 0, { seq: 7 })
    const sameEnd = windowOf(Array.from({ length: 300 }, (_, index) => entry(`e${index + 600}`)), 600, { seq: 7 })
    const longer = windowOf(Array.from({ length: 301 }, (_, index) => entry(`e${index + 600}`)), 600, { seq: 7 })

    expect(shouldReplaceConversationWithSnapshot(cached, sameEnd)).toBe(false)
    expect(shouldReplaceConversationWithSnapshot(cached, longer)).toBe(true)
  })

  it('prefers a whole document over a window', () => {
    const cached = windowOf([entry('a')], 0, { seq: 9 })

    expect(shouldReplaceConversationWithSnapshot(cached, { entries: [entry('a')], seq: 1 })).toBe(true)
  })
})
