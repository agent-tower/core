import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionLogReader, type SessionLogDb } from '../session-log-reader.js';
import type { LogWindowRequest } from '../../output/log-window.js';
import type { NormalizedConversation, NormalizedEntry } from '../../output/types.js';

type Row = { logSnapshot: string | null; updatedAt: Date };

function conversation(turns: number): NormalizedConversation {
  const entries: NormalizedEntry[] = [];
  for (let turn = 0; turn < turns; turn++) {
    entries.push(
      { id: `u${turn}`, timestamp: turn, entryType: 'user_message', content: `question ${turn}` },
      { id: `a${turn}`, timestamp: turn, entryType: 'assistant_message', content: `answer ${turn}` },
    );
  }
  return { seq: turns, entries };
}

/** A database client over one row; `gate` holds snapshot reads until it resolves. */
function client(row: () => Row, gate?: Promise<void>) {
  const findUnique = vi.fn(async ({ select }: { select: Record<string, boolean> }) => {
    if (select.logSnapshot && gate) await gate;
    const current = row();
    return Object.fromEntries(Object.keys(select).map((key) => [key, current[key as keyof Row]]));
  });
  const db = { session: { findUnique } } as unknown as SessionLogDb;
  const snapshotReads = () => findUnique.mock.calls.filter(([args]) => args.select.logSnapshot).length;
  return { db, findUnique, snapshotReads };
}

const tail: LogWindowRequest = { kind: 'tail', size: 3 };
const page: LogWindowRequest = { kind: 'before', before: 4, size: 300 };

describe('session log reader windows', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the parsed log while pages use it and releases it a minute after the last use', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const reader = new SessionLogReader();
    const row: Row = { logSnapshot: JSON.stringify(conversation(4)), updatedAt: new Date(1_000) };
    const { db, snapshotReads } = client(() => row);

    await reader.readLogWindow(db, 's1', page);
    expect(snapshotReads()).toBe(1);
    // Each use within the minute extends the copy's life, also past the first minute.
    vi.advanceTimersByTime(50_000);
    await reader.readLogWindow(db, 's1', page);
    vi.advanceTimersByTime(50_000);
    await reader.readLogWindow(db, 's1', page);
    expect(snapshotReads()).toBe(1);
    // One minute (plus the timer's slack) after the last use it is gone.
    vi.advanceTimersByTime(61_001);
    await reader.readLogWindow(db, 's1', page);
    expect(snapshotReads()).toBe(2);
  });

  it('never lets an older read replace a newer cached tail', async () => {
    const reader = new SessionLogReader();
    const older: Row = { logSnapshot: JSON.stringify(conversation(3)), updatedAt: new Date(1_000) };
    const newer: Row = { logSnapshot: JSON.stringify(conversation(5)), updatedAt: new Date(2_000) };
    let release!: () => void;
    const slow = client(() => older, new Promise<void>((resolve) => { release = resolve; }));
    const current = client(() => newer);

    // A read that saw version 1 is still loading when version 2 is read and cached.
    const stale = reader.readLogWindow(slow.db, 's1', tail);
    await vi.waitFor(() => expect(slow.snapshotReads()).toBe(1));
    const fresh = await reader.readLogWindow(current.db, 's1', tail);
    expect(JSON.parse(fresh!).window.total).toBe(10);
    release();
    expect(JSON.parse((await stale)!).window.total).toBe(6);

    // Version 2 is still served from the cache.
    expect(await reader.readLogWindow(current.db, 's1', tail)).toBe(fresh);
    expect(current.snapshotReads()).toBe(1);
  });

  it('answers null for an unknown session and an empty window without a stored log', async () => {
    const reader = new SessionLogReader();
    const missing = { session: { findUnique: vi.fn(async () => null) } } as unknown as SessionLogDb;
    expect(await reader.readLogWindow(missing, 'nope', tail)).toBeNull();

    const { db } = client(() => ({ logSnapshot: null, updatedAt: new Date(1_000) }));
    expect(JSON.parse((await reader.readLogWindow(db, 's1', tail))!)).toEqual({
      seq: 0,
      entries: [],
      window: { offset: 0, total: 0, hasOlder: false, head: null },
      summary: { todos: null, tokenUsage: null },
    });
  });
});
