import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Operation } from 'fast-json-patch'
import type { NormalizedEntry } from '@agent-tower/shared/log-adapter'
import type { NormalizedConversation } from '../conversation-patch'
import {
  applyWindowPatch,
  entriesWithHead,
  mergeFreshTail,
  normalizeWindowResponse,
  prependOlderPage,
  translateWindowPatch,
  truncateWindow,
  windowEnd,
} from '../conversation-window'

function entry(id: string, content = id, entryType: NormalizedEntry['entryType'] = 'assistant_message'): NormalizedEntry {
  return { id, timestamp: 0, entryType, content }
}

function user(id: string, timestamp = 0): NormalizedEntry {
  return { id, timestamp, entryType: 'user_message', content: `question ${id}` }
}

function tool(id: string): NormalizedEntry {
  return {
    id,
    timestamp: 0,
    entryType: 'tool_use',
    content: `tool ${id}`,
    metadata: { action: 'command_run', status: 'in_progress' },
  }
}

/** A window over absolute indices `[offset, offset + entries.length)` of a log with `total` entries. */
function windowOf(
  entries: NormalizedEntry[],
  offset: number,
  options: { total?: number; head?: { index: number; entry: NormalizedEntry } | null; seq?: number } = {},
): NormalizedConversation {
  return {
    entries,
    seq: options.seq ?? 1,
    window: {
      offset,
      total: options.total ?? offset + entries.length,
      hasOlder: offset > 0,
      head: options.head ?? null,
    },
    summary: { todos: null, tokenUsage: null },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('translateWindowPatch', () => {
  it('rewrites ops inside the window to window indices', () => {
    const translation = translateWindowPatch([
      { op: 'replace', path: '/entries/105/content', value: 'streamed' },
      { op: 'add', path: '/entries/105/metadata', value: { status: 'success' } },
      { op: 'replace', path: '/entries/100/metadata/status', value: 'success' },
      { op: 'replace', path: '/entries/101', value: entry('x') },
    ], 100)

    expect(translation).toEqual({
      kind: 'apply',
      operations: [
        { op: 'replace', path: '/entries/5/content', value: 'streamed' },
        { op: 'add', path: '/entries/5/metadata', value: { status: 'success' } },
        { op: 'replace', path: '/entries/0/metadata/status', value: 'success' },
        { op: 'replace', path: '/entries/1', value: entry('x') },
      ],
      skipped: [],
    })
  })

  it('skips in-place changes below the window and reports them with absolute paths', () => {
    const below: Operation[] = [
      { op: 'replace', path: '/entries/3', value: entry('x') },
      { op: 'replace', path: '/entries/3/content', value: 'text' },
      { op: 'replace', path: '/entries/99/metadata/status', value: 'failed' },
      { op: 'add', path: '/entries/0/metadata', value: { textBlock: null } },
    ]

    expect(translateWindowPatch(below, 100)).toEqual({ kind: 'apply', operations: [], skipped: below })
  })

  it('reloads for an insert below the window and for replace /entries', () => {
    expect(translateWindowPatch([{ op: 'add', path: '/entries/99', value: entry('x') }], 100))
      .toMatchObject({ kind: 'reload' })
    expect(translateWindowPatch([
      { op: 'replace', path: '/entries/120/content', value: 'kept?' },
      { op: 'replace', path: '/entries', value: [] },
    ], 100)).toMatchObject({ kind: 'reload' })
    // Even a window at offset 0 reloads: the value is the full (not light) history.
    expect(translateWindowPatch([{ op: 'replace', path: '/entries', value: [] }], 0))
      .toMatchObject({ kind: 'reload' })
  })

  it('passes add /sessionId and unknown shapes through unchanged', () => {
    const sessionId: Operation = { op: 'add', path: '/sessionId', value: 'agent-1' }
    const remove: Operation = { op: 'remove', path: '/entries/3' }
    const nonCanonical: Operation = { op: 'replace', path: '/entries/0105/content', value: 'x' }
    const unknownBelow: Operation = { op: 'replace', path: '/entries/3/title', value: 'x' }

    expect(translateWindowPatch([sessionId, remove, nonCanonical, unknownBelow], 100)).toEqual({
      kind: 'apply',
      operations: [sessionId, remove, nonCanonical, unknownBelow],
      skipped: [],
    })
  })

  it('keeps the order of a mixed batch', () => {
    const translation = translateWindowPatch([
      { op: 'replace', path: '/entries/2/content', value: 'below' },
      { op: 'add', path: '/entries/110', value: entry('appended') },
      { op: 'add', path: '/sessionId', value: 'agent-1' },
      { op: 'add', path: '/entries/110/metadata', value: { status: 'success' } },
    ], 100)

    expect(translation).toEqual({
      kind: 'apply',
      operations: [
        { op: 'add', path: '/entries/10', value: entry('appended') },
        { op: 'add', path: '/sessionId', value: 'agent-1' },
        { op: 'add', path: '/entries/10/metadata', value: { status: 'success' } },
      ],
      skipped: [{ op: 'replace', path: '/entries/2/content', value: 'below' }],
    })
  })
})

describe('applyWindowPatch', () => {
  it('applies a streaming update with the offset and keeps untouched entries', () => {
    const conversation = windowOf([user('u'), entry('a', 'partial'), entry('b')], 40)
    const result = applyWindowPatch(conversation, [{ op: 'replace', path: '/entries/41/content', value: 'complete' }])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.conversation.entries.map((item) => item.content)).toEqual(['question u', 'complete', 'b'])
    expect(result.conversation.entries[0]).toBe(conversation.entries[0])
    expect(result.conversation.window).toBe(conversation.window)
    expect(result.skipped).toEqual([])
  })

  it('extends the window and its total on appends', () => {
    const conversation = windowOf([user('u'), entry('a')], 40, { total: 42 })
    const result = applyWindowPatch(conversation, [
      { op: 'add', path: '/entries/42', value: entry('b') },
      { op: 'add', path: '/entries/43', value: entry('c') },
    ])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.conversation.entries.map((item) => item.id)).toEqual(['u', 'a', 'b', 'c'])
    expect(result.conversation.window).toMatchObject({ offset: 40, total: 44 })
    expect(windowEnd(result.conversation)).toBe(44)
  })

  it('returns the same conversation when every op is below the window', () => {
    const conversation = windowOf([user('u')], 40)
    const op: Operation = { op: 'replace', path: '/entries/12/metadata/status', value: 'success' }
    const result = applyWindowPatch(conversation, [op])

    expect(result).toEqual({ ok: true, conversation, skipped: [op] })
  })

  it('applies a metadata add inside the window and skips one below it', () => {
    const conversation = windowOf([user('u'), tool('t')], 10)
    const result = applyWindowPatch(conversation, [
      { op: 'add', path: '/entries/3/metadata', value: { status: 'success' } },
      { op: 'add', path: '/entries/11/metadata', value: { action: 'command_run', status: 'success' } },
    ])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.conversation.entries[1].metadata?.status).toBe('success')
    expect(result.skipped).toEqual([{ op: 'add', path: '/entries/3/metadata', value: { status: 'success' } }])
  })

  it('applies add /sessionId to a window', () => {
    const result = applyWindowPatch(windowOf([user('u')], 10), [{ op: 'add', path: '/sessionId', value: 'agent-7' }])

    expect(result.ok && result.conversation.sessionId).toBe('agent-7')
  })

  it('asks for a reload on an insert below the window or replace /entries', () => {
    const conversation = windowOf([user('u')], 10)

    expect(applyWindowPatch(conversation, [{ op: 'add', path: '/entries/9', value: entry('x') }]))
      .toMatchObject({ ok: false, kind: 'reload' })
    expect(applyWindowPatch(conversation, [{ op: 'replace', path: '/entries', value: [entry('x')] }]))
      .toMatchObject({ ok: false, kind: 'reload' })
  })

  it('rejects the whole batch when a translated op does not fit', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const conversation = windowOf([user('u')], 10)
    // Index 12 is past the window's end (11): an append may only extend it by one.
    const result = applyWindowPatch(conversation, [
      { op: 'replace', path: '/entries/10/content', value: 'changed' },
      { op: 'add', path: '/entries/12', value: entry('gap') },
    ])

    expect(result).toMatchObject({ ok: false, kind: 'unsupported' })
  })

  it('keeps today’s behaviour for whole documents, including replace /entries', () => {
    const conversation: NormalizedConversation = { entries: [entry('a'), entry('b')], seq: 1 }
    const result = applyWindowPatch(conversation, [
      { op: 'replace', path: '/entries/1/content', value: 'changed' },
      { op: 'replace', path: '/entries', value: [entry('x')] },
    ])

    expect(result.ok && result.conversation.entries.map((item) => item.id)).toEqual(['x'])
    expect(result.ok && result.conversation.window).toBeUndefined()
  })
})

describe('mergeFreshTail', () => {
  const cachedEntries = [user('u0'), entry('a'), user('u1'), entry('b'), user('u2'), entry('c', 'old')]

  it('keeps the cached entries below a fresh tail that overlaps them', () => {
    const head = { index: 3, entry: user('u-head') }
    const cached = windowOf(cachedEntries, 10, { head })
    const fresh = windowOf([user('u2'), entry('c', 'new'), entry('d')], 14, { total: 17, seq: 9 })
    const merged = mergeFreshTail(cached, fresh)

    expect(merged.entries.map((item) => item.content)).toEqual([
      'question u0', 'a', 'question u1', 'b', 'question u2', 'new', 'd',
    ])
    expect(merged.window).toEqual({ offset: 10, total: 17, hasOlder: true, head })
    expect(merged.seq).toBe(9)
    expect(merged.summary).toBe(fresh.summary)
  })

  it('joins a fresh tail that starts exactly where the cached entries end', () => {
    const cached = windowOf(cachedEntries, 10)
    const fresh = windowOf([user('u3'), entry('e')], 16)

    expect(mergeFreshTail(cached, fresh).entries.map((item) => item.id))
      .toEqual(['u0', 'a', 'u1', 'b', 'u2', 'c', 'u3', 'e'])
  })

  it('does not merge windows that do not touch or start at the same place', () => {
    const cached = windowOf(cachedEntries, 10)

    expect(mergeFreshTail(cached, windowOf([user('u9')], 17))).toEqual(windowOf([user('u9')], 17))
    // A fresh tail starting at or before the cached offset already holds more.
    const earlier = windowOf([user('u0'), entry('a')], 10)
    expect(mergeFreshTail(cached, earlier)).toBe(earlier)
  })

  it('does not merge when the entries disagree where they overlap', () => {
    const cached = windowOf(cachedEntries, 10)
    const fresh = windowOf([user('replaced'), entry('c')], 14)

    expect(mergeFreshTail(cached, fresh)).toBe(fresh)
  })

  it('does not merge into an outdated window, a whole document or without a cache', () => {
    const fresh = windowOf([user('u2'), entry('c')], 14)

    expect(mergeFreshTail({ ...windowOf(cachedEntries, 10), historyOutdated: true }, fresh)).toBe(fresh)
    expect(mergeFreshTail({ entries: cachedEntries, seq: 1 }, fresh)).toBe(fresh)
    expect(mergeFreshTail(undefined, fresh)).toBe(fresh)
    // A whole document from the server never merges either.
    const whole: NormalizedConversation = { entries: [entry('w')], seq: 3 }
    expect(mergeFreshTail(windowOf(cachedEntries, 10), whole)).toBe(whole)
  })
})

describe('prependOlderPage', () => {
  it('puts a page in front and takes the offset, hasOlder and head from it', () => {
    const current = windowOf([user('u5'), entry('e')], 300, { head: { index: 12, entry: user('old-head') }, total: 302 })
    const pageHead = { index: 50, entry: user('page-head') }
    const page = windowOf([entry('p1'), entry('p2')], 298, { head: pageHead, total: 305 })
    const result = prependOlderPage(current, page)

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.conversation.entries.map((item) => item.id)).toEqual(['p1', 'p2', 'u5', 'e'])
    expect(result.conversation.window).toEqual({ offset: 298, total: 302, hasOlder: true, head: pageHead })
  })

  it('drops the head once the page reaches the beginning', () => {
    const current = windowOf([user('u1'), entry('b')], 2, { head: { index: 0, entry: user('u0') } })
    const page = windowOf([user('u0'), entry('a')], 0)
    const result = prependOlderPage(current, page)

    expect(result.ok && result.conversation.window).toEqual({ offset: 0, total: 4, hasOlder: false, head: null })
    expect(result.ok && entriesWithHead(result.conversation).map((item) => item.id)).toEqual(['u0', 'a', 'u1', 'b'])
  })

  it('drops a head that is not above the new offset', () => {
    const current = windowOf([user('u5')], 10)
    const page = { ...windowOf([entry('p')], 9), window: { offset: 9, total: 11, hasOlder: true, head: { index: 9, entry: user('bad') } } }

    expect(prependOlderPage(current, page)).toMatchObject({ ok: true, conversation: { window: { head: null } } })
  })

  it('refuses a page that does not end at the window offset, or an empty one', () => {
    const current = windowOf([user('u5')], 10)

    expect(prependOlderPage(current, windowOf([entry('p')], 8))).toMatchObject({ ok: false })
    expect(prependOlderPage(current, windowOf([], 10))).toMatchObject({ ok: false })
    expect(prependOlderPage({ entries: [entry('w')] }, windowOf([entry('p')], 0))).toMatchObject({ ok: false })
  })
})

describe('truncateWindow', () => {
  it('cuts at the first turn start in the last entries and records it in the window', () => {
    const entries = [user('u0'), entry('a'), entry('b'), user('u1'), entry('c'), user('u2'), entry('d')]
    const truncated = truncateWindow(windowOf(entries, 100, { head: { index: 40, entry: user('head') }, total: 107 }), 5)

    // entries.length - keep = 2: the first turn start at or after index 2 is u1 (index 3).
    expect(truncated.entries.map((item) => item.id)).toEqual(['u1', 'c', 'u2', 'd'])
    expect(truncated.window).toEqual({ offset: 103, total: 107, hasOlder: true, head: null })
  })

  it('leaves the window as it is without a turn start in that range or when it is short', () => {
    const longTurn = windowOf([user('u0'), entry('a'), entry('b'), entry('c'), entry('d')], 0)

    expect(truncateWindow(longTurn, 3)).toBe(longTurn)
    expect(truncateWindow(longTurn, 5)).toBe(longTurn)
  })
})

describe('normalizeWindowResponse', () => {
  it('reads a window answer as a conversation', () => {
    const head = { index: 3, entry: user('head') }
    const conversation = normalizeWindowResponse({
      sessionId: 'agent-1',
      seq: 7,
      entries: [entry('a')],
      window: { offset: 10, total: 11, hasOlder: true, head },
      summary: { todos: [{ content: 'step', status: 'pending' }], tokenUsage: { totalTokens: 5 } },
    })

    expect(conversation).toEqual({
      sessionId: 'agent-1',
      seq: 7,
      entries: [entry('a')],
      isTruncated: false,
      window: { offset: 10, total: 11, hasOlder: true, head },
      summary: { todos: [{ content: 'step', status: 'pending' }], tokenUsage: { totalTokens: 5 } },
    })
  })

  it('reads malformed parts as empty', () => {
    const conversation = normalizeWindowResponse({ seq: 1 } as never)

    expect(conversation.entries).toEqual([])
    expect(conversation.window).toEqual({ offset: 0, total: 0, hasOlder: false, head: null })
    expect(conversation.summary).toEqual({ todos: null, tokenUsage: null })
  })
})
