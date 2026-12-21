import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { LIGHT_TOOL_CONTENT_LIMIT } from '../log-view.js'
import {
  LOG_WINDOW_CAP,
  alignLogWindow,
  buildLogWindow,
  isTurnStart,
  summarizeLog,
  type LogWindowRequest,
} from '../log-window.js'
import type { NormalizedConversation, NormalizedEntry, TodoItem } from '../types.js'

/**
 * A log from a pattern, one entry per character: `U` user message,
 * `F` user feedback, `a` assistant message, `t` tool call.
 */
function log(pattern: string): NormalizedEntry[] {
  return [...pattern].map((kind, index): NormalizedEntry => {
    if (kind === 'U') return { id: `e${index}`, timestamp: index, entryType: 'user_message', content: `question ${index}` }
    if (kind === 'F') return { id: `e${index}`, timestamp: index, entryType: 'user_feedback', content: `feedback ${index}` }
    if (kind === 't') return { id: `e${index}`, timestamp: index, entryType: 'tool_use', content: `Running: step ${index}`, metadata: { action: 'command_run', status: 'success' } }
    return { id: `e${index}`, timestamp: index, entryType: 'assistant_message', content: `answer ${index}` }
  })
}

const tail = (size: number): LogWindowRequest => ({ kind: 'tail', size })
const page = (before: number, size = 300): LogWindowRequest => ({ kind: 'before', before, size })

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function todoEntry(id: string, timestamp: number, todos: unknown): NormalizedEntry {
  return { id, timestamp, entryType: 'tool_use', content: 'Update todos', metadata: { action: 'todo_management', todos: todos as TodoItem[] } }
}

function tokenEntry(id: string, tokenUsage: { totalTokens?: number; modelContextWindow?: number }): NormalizedEntry {
  return { id, timestamp: 1, entryType: 'token_usage_info', content: 'Tokens', metadata: { tokenUsage } }
}

describe('log window alignment', () => {
  it('starts a tail shorter than the log at the turn that holds its first entry', () => {
    // Turns start at 0 and 5; the last 3 entries are 7..9, inside the turn at 5.
    expect(alignLogWindow(log('UaaaaUaaaa'), tail(3))).toEqual({ start: 5, end: 10, headIndex: null })
    // A target exactly on a turn start keeps it.
    expect(alignLogWindow(log('UaaaaUaaaa'), tail(5))).toEqual({ start: 5, end: 10, headIndex: null })
  })

  it('returns the whole log for a tail longer than the log', () => {
    expect(alignLogWindow(log('UaaUa'), tail(50))).toEqual({ start: 0, end: 5, headIndex: null })
  })

  it('starts at 0 when no user entry precedes the target', () => {
    expect(alignLogWindow(log('aaaaaaaaaa'), tail(3))).toEqual({ start: 0, end: 10, headIndex: null })
    // Agent output before the first user message belongs to the first page.
    expect(alignLogWindow(log('aaaUaaaa'), tail(6))).toEqual({ start: 0, end: 8, headIndex: null })
    expect(alignLogWindow(log('aaaUaaaa'), tail(4))).toEqual({ start: 3, end: 8, headIndex: null })
  })

  it('treats user feedback as a turn start', () => {
    expect(isTurnStart(log('F')[0])).toBe(true)
    expect(isTurnStart(log('U')[0])).toBe(true)
    expect(isTurnStart(log('a')[0])).toBe(false)
    expect(isTurnStart(null)).toBe(false)
    expect(alignLogWindow(log('UaaFaa'), tail(2))).toEqual({ start: 3, end: 6, headIndex: null })
  })

  it('cuts a turn longer than the cap and points at its user message', () => {
    // The turn opened at 3 is 11 entries long; the cap is 5.
    expect(alignLogWindow(log('UaaUaaaaaaaaaa'), tail(2), 5)).toEqual({ start: 9, end: 14, headIndex: 3 })
    // The head is the nearest turn start before the window, here a feedback.
    expect(alignLogWindow(log('UaFaaaaaaaaa'), tail(1), 4)).toEqual({ start: 8, end: 12, headIndex: 2 })
  })

  it('keeps a turn exactly as long as the cap whole', () => {
    expect(alignLogWindow(log('UaUaaaa'), tail(1), 5)).toEqual({ start: 2, end: 7, headIndex: null })
    expect(alignLogWindow(log('UaUaaaaa'), tail(1), 5)).toEqual({ start: 3, end: 8, headIndex: 2 })
  })

  it('cuts a long log without user entries and has no head', () => {
    expect(alignLogWindow(log('aaaaaaaaaaaa'), tail(2), 5)).toEqual({ start: 7, end: 12, headIndex: null })
  })

  it('ends a page at before, or at the end when before is past it', () => {
    const entries = log('UaaUaa')
    expect(alignLogWindow(entries, page(100, 2))).toEqual({ start: 3, end: 6, headIndex: null })
    expect(alignLogWindow(entries, page(3, 2))).toEqual({ start: 0, end: 3, headIndex: null })
    expect(alignLogWindow(entries, page(0, 2))).toEqual({ start: 0, end: 0, headIndex: null })
    expect(alignLogWindow([], tail(300))).toEqual({ start: 0, end: 0, headIndex: null })
  })

  it('pages through any log without gaps or overlaps', () => {
    const kinds = fc.constantFrom('U', 'F', 'a', 't', 'a', 'a', 't')
    fc.assert(fc.property(
      fc.array(kinds, { maxLength: 120 }),
      fc.integer({ min: 1, max: 40 }),
      fc.integer({ min: 1, max: 40 }),
      fc.integer({ min: 1, max: 60 }),
      (pattern, tailSize, limit, extraCap) => {
        const entries = log(pattern.join(''))
        // The cap is never below the request size (1,000 vs 2,000 in production).
        const cap = Math.max(tailSize, limit) + extraCap
        const pages: Array<{ start: number; end: number }> = []
        let range = alignLogWindow(entries, tail(tailSize), cap)
        expect(range.end).toBe(entries.length)
        for (;;) {
          pages.unshift(range)
          expect(range.end - range.start).toBeLessThanOrEqual(cap)
          if (range.headIndex !== null) {
            // Cut inside a turn: the head opened it and nothing between them is a turn start.
            expect(isTurnStart(entries[range.headIndex])).toBe(true)
            expect(range.headIndex).toBeLessThan(range.start)
            expect(entries.slice(range.headIndex + 1, range.start + 1).some(isTurnStart)).toBe(false)
          } else if (range.start > 0 && range.end - range.start < cap) {
            expect(isTurnStart(entries[range.start])).toBe(true)
          }
          if (range.start === 0) break
          const next = alignLogWindow(entries, page(range.start, limit), cap)
          expect(next.end).toBe(range.start)
          expect(next.start).toBeLessThan(next.end)
          range = next
        }
        const covered = pages.flatMap(({ start, end }) => entries.slice(start, end))
        expect(covered).toEqual(entries)
      },
    ), { numRuns: 300 })
  })
})

describe('log summary', () => {
  const todos = (label: string, status = 'pending'): TodoItem[] => [{ content: `${label} 1`, status }, { content: `${label} 2`, status: 'completed' }]

  it('picks the meaningful todo list with the latest timestamp', () => {
    const summary = summarizeLog([
      todoEntry('a', 30, todos('late')),
      todoEntry('b', 10, todos('early')),
    ])
    expect(summary.todos).toEqual(todos('late'))
  })

  it('lets the later entry win a timestamp tie', () => {
    expect(summarizeLog([todoEntry('a', 5, todos('first')), todoEntry('b', 5, todos('second'))]).todos).toEqual(todos('second'))
  })

  it('skips lists with blank or incomplete items, empty lists and other actions', () => {
    const kept = todos('kept')
    const summary = summarizeLog([
      todoEntry('a', 1, kept),
      todoEntry('b', 2, [{ content: 'ok', status: 'pending' }, { content: '   ', status: 'pending' }]),
      todoEntry('c', 3, [{ content: 'no status', status: '' }]),
      todoEntry('d', 4, []),
      todoEntry('e', 5, [null]),
      todoEntry('f', 6, [{ content: 7, status: 'pending' }]),
      { id: 'g', timestamp: 7, entryType: 'tool_use', content: 'Read', metadata: { action: 'file_read', todos: todos('wrong action') } },
      { id: 'h', timestamp: 8, entryType: 'assistant_message', content: 'text', metadata: { action: 'todo_management', todos: todos('not a tool') } },
    ])
    expect(summary.todos).toBe(kept)
  })

  it('ignores todo lists without a timestamp, like the web client', () => {
    const entry = todoEntry('a', 1, todos('x'))
    delete (entry as Partial<NormalizedEntry>).timestamp
    expect(summarizeLog([entry]).todos).toBeNull()
  })

  it('takes the last token usage with a positive total', () => {
    const summary = summarizeLog([
      tokenEntry('a', { totalTokens: 100, modelContextWindow: 200_000 }),
      tokenEntry('b', { totalTokens: 250 }),
      tokenEntry('c', { totalTokens: 0, modelContextWindow: 200_000 }),
      { id: 'd', timestamp: 1, entryType: 'token_usage_info', content: 'Tokens' },
    ])
    expect(summary.tokenUsage).toEqual({ totalTokens: 250 })
    expect(summarizeLog([tokenEntry('a', { totalTokens: 9, modelContextWindow: 1000 })]).tokenUsage).toEqual({ totalTokens: 9, modelContextWindow: 1000 })
  })

  it('is empty without todos or token usage, and tolerates malformed entries', () => {
    expect(summarizeLog([])).toEqual({ todos: null, tokenUsage: null })
    expect(summarizeLog([null, 3, 'x', tokenEntry('a', { totalTokens: 0 })] as unknown as NormalizedEntry[])).toEqual({ todos: null, tokenUsage: null })
  })
})

describe('log window answer', () => {
  const output = `Reading /repo/SPEC.md\n\n${'y'.repeat(LIGHT_TOOL_CONTENT_LIMIT * 2)}`

  it('keeps the top-level fields, maps the window to light entries and summarizes the whole log', () => {
    const entries: NormalizedEntry[] = [
      todoEntry('todo', 1, [{ content: 'Write tests', status: 'in_progress' }]),
      tokenEntry('tokens', { totalTokens: 1234, modelContextWindow: 200_000 }),
      { id: 'u1', timestamp: 3, entryType: 'user_message', content: 'Next' },
      { id: 't', timestamp: 4, entryType: 'tool_use', content: output, metadata: { action: 'file_read', status: 'success', toolContent: [{ type: 'text', text: 'dup' }] } },
      { id: 'a', timestamp: 5, entryType: 'assistant_message', content: 'Done.' },
    ]
    const conversation = deepFreeze<NormalizedConversation>({ sessionId: 'agent-1', seq: 42, entries })
    const before = structuredClone(conversation)

    const answer = buildLogWindow(conversation, tail(2))

    expect(answer).toEqual({
      sessionId: 'agent-1',
      seq: 42,
      entries: [
        entries[2],
        { id: 't', timestamp: 4, entryType: 'tool_use', content: 'Reading /repo/SPEC.md', contentOmitted: output.length, metadata: { action: 'file_read', status: 'success' } },
        entries[4],
      ],
      window: { offset: 2, total: 5, hasOlder: true, head: null },
      summary: { todos: [{ content: 'Write tests', status: 'in_progress' }], tokenUsage: { totalTokens: 1234, modelContextWindow: 200_000 } },
    })
    // Untouched entries are passed through, never copied or changed.
    expect(answer.entries[0]).toBe(entries[2])
    expect(conversation).toEqual(before)
  })

  it('answers an empty window for an empty log, with seq 0 when absent', () => {
    expect(buildLogWindow({ entries: [] }, tail(300))).toEqual({
      seq: 0,
      entries: [],
      window: { offset: 0, total: 0, hasOlder: false, head: null },
      summary: { todos: null, tokenUsage: null },
    })
    expect(buildLogWindow({ entries: log('Ua'), seq: 3 }, page(0))).toMatchObject({ seq: 3, entries: [], window: { offset: 0, total: 2, hasOlder: false, head: null } })
  })

  it('cuts a turn longer than the cap and sends its user message as head', () => {
    const entries = log(`UaaaaaaaaaU${'t'.repeat(LOG_WINDOW_CAP + 500)}`)
    const answer = buildLogWindow({ entries }, tail(300))

    expect(answer.window).toEqual({ offset: entries.length - LOG_WINDOW_CAP, total: entries.length, hasOlder: true, head: { index: 10, entry: entries[10] } })
    expect(answer.entries).toHaveLength(LOG_WINDOW_CAP)
    expect(answer.entries[0]).toBe(entries[entries.length - LOG_WINDOW_CAP])

    // The page before it ends at the cut and starts at the turn it cut.
    const older = buildLogWindow({ entries }, page(answer.window.offset))
    expect(older.window).toEqual({ offset: 10, total: entries.length, hasOlder: true, head: null })
    expect(older.entries).toHaveLength(answer.window.offset - 10)
  })
})
