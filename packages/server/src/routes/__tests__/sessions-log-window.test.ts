import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessAuthService } from '../../services/access-auth.service.js';

const { findSession } = vi.hoisted(() => ({ findSession: vi.fn() }));

vi.mock('../../core/container.js', () => ({
  getMessageDeliveryService: () => ({}),
  getSessionManager: () => ({}),
}));
vi.mock('../../utils/index.js', () => ({
  prisma: { session: { findUnique: findSession }, workspace: { findUnique: vi.fn() } },
}));
vi.mock('../../executors/index.js', () => ({ getProviderById: vi.fn() }));
vi.mock('../../services/team-scheduler.service.js', () => ({ TeamSchedulerService: class {} }));
// Count light mappings made for windows; the whole-log views call the
// module's own binding and are not counted.
vi.mock('../../output/log-view.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../output/log-view.js')>();
  return { ...actual, toLightEntry: vi.fn(actual.toLightEntry) };
});

import { sessionRoutes } from '../sessions.js';
import { sessionMsgStoreManager } from '../../output/msg-store.js';
import { LIGHT_TOOL_CONTENT_LIMIT, toLightConversation, toLightEntry } from '../../output/log-view.js';
import { LOG_WINDOW_CAP } from '../../output/log-window.js';
import { sessionLogReader } from '../../services/session-log-reader.js';
import type { NormalizedConversation, NormalizedEntry } from '../../output/types.js';

const output = `Reading /repo/SPEC.md\n\n${'y'.repeat(LIGHT_TOOL_CONTENT_LIMIT * 2)}`;

function userEntry(index: number): NormalizedEntry {
  return { id: `u${index}`, timestamp: index, entryType: 'user_message', content: `question ${index}` };
}

function toolEntry(index: number): NormalizedEntry {
  return {
    id: `t${index}`,
    timestamp: index,
    entryType: 'tool_use',
    content: output,
    metadata: { action: 'file_read', status: 'success', toolContent: [{ type: 'text', text: 'dup' }] },
  };
}

function answerEntry(index: number): NormalizedEntry {
  return { id: `a${index}`, timestamp: index, entryType: 'assistant_message', content: `answer ${index}` };
}

const lightTool = (index: number) => ({
  id: `t${index}`,
  timestamp: index,
  entryType: 'tool_use',
  content: 'Reading /repo/SPEC.md',
  contentOmitted: output.length,
  metadata: { action: 'file_read', status: 'success' },
});

/** Three turns of four entries: user, tool, tool, answer. A todo list and token usage sit in the first turn. */
function storedConversation(): NormalizedConversation {
  const entries: NormalizedEntry[] = [];
  for (let turn = 0; turn < 3; turn++) {
    const base = turn * 4;
    entries.push(userEntry(base), toolEntry(base + 1), toolEntry(base + 2), answerEntry(base + 3));
  }
  entries[2] = { id: 'todo', timestamp: 2, entryType: 'tool_use', content: 'Update todos', metadata: { action: 'todo_management', todos: [{ content: 'Ship it', status: 'in_progress' }] } };
  entries[3] = { id: 'tokens', timestamp: 3, entryType: 'token_usage_info', content: 'Tokens: 900', metadata: { tokenUsage: { totalTokens: 900, modelContextWindow: 200_000 } } };
  return { sessionId: 'agent-1', seq: 17, entries };
}

let stored: NormalizedConversation;
let row: { logSnapshot: string | null; updatedAt: Date } | null;

async function app() {
  const instance = Fastify();
  await instance.register(sessionRoutes, { prefix: '/api' });
  return instance;
}

const snapshotReads = () => findSession.mock.calls.filter(([args]) => args.select.logSnapshot).length;

describe('session log window route', () => {
  beforeEach(() => {
    vi.spyOn(AccessAuthService, 'isEnabled').mockResolvedValue(false);
    sessionLogReader.clear();
    sessionMsgStoreManager.remove('live-1');
    vi.mocked(toLightEntry).mockClear();
    stored = storedConversation();
    row = { logSnapshot: JSON.stringify(stored), updatedAt: new Date(1_000) };
    findSession.mockReset();
    findSession.mockImplementation(async ({ select }: { select: Record<string, boolean> }) => {
      if (!row) return null;
      return Object.fromEntries(Object.keys(select).map((key) => [key, row![key as keyof typeof row]]));
    });
  });

  it.each([
    ['', 'Give exactly one of tail and before'],
    ['?limit=10', 'Give exactly one of tail and before'],
    ['?tail=10&before=5', 'Give exactly one of tail and before'],
    ['?tail=0', 'tail must be an integer from 1 to 1000'],
    ['?tail=1001', 'tail must be an integer from 1 to 1000'],
    ['?tail=abc', 'tail must be an integer from 1 to 1000'],
    ['?tail=1.5', 'tail must be an integer from 1 to 1000'],
    ['?tail=-1', 'tail must be an integer from 1 to 1000'],
    ['?tail=', 'tail must be an integer from 1 to 1000'],
    ['?tail=1e2', 'tail must be an integer from 1 to 1000'],
    ['?tail=%2010', 'tail must be an integer from 1 to 1000'],
    ['?tail=5&tail=6', 'tail must be an integer from 1 to 1000'],
    ['?tail=10&limit=5', 'limit is only allowed with before'],
    ['?before=-1', 'before must be an integer of 0 or more'],
    ['?before=abc', 'before must be an integer of 0 or more'],
    ['?before=2.5', 'before must be an integer of 0 or more'],
    ['?before=99999999999999999', 'before must be an integer of 0 or more'],
    ['?before=10&limit=0', 'limit must be an integer from 1 to 1000'],
    ['?before=10&limit=1001', 'limit must be an integer from 1 to 1000'],
    ['?before=10&limit=x', 'limit must be an integer from 1 to 1000'],
  ])('rejects the query %j', async (query, error) => {
    const server = await app();
    const response = await server.inject({ method: 'GET', url: `/api/sessions/s1/logs/window${query}` });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error });
    expect(findSession).not.toHaveBeenCalled();
  });

  it('accepts the size limits and ignores unknown parameters', async () => {
    const server = await app();
    for (const query of ['tail=1', 'tail=1000', 'before=0', 'before=12&limit=1000', 'before=9007199254740991', 'tail=5&_=123']) {
      expect((await server.inject({ method: 'GET', url: `/api/sessions/s1/logs/window?${query}` })).statusCode).toBe(200);
    }
  });

  it('answers 404 for an unknown session', async () => {
    row = null;
    const server = await app();
    const response = await server.inject({ method: 'GET', url: '/api/sessions/missing/logs/window?tail=300' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Session not found' });
  });

  it('answers an empty window for a session without a stored log', async () => {
    row = { logSnapshot: null, updatedAt: new Date(1_000) };
    const server = await app();
    for (const query of ['tail=300', 'before=40&limit=10']) {
      const response = await server.inject({ method: 'GET', url: `/api/sessions/s1/logs/window?${query}` });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        seq: 0,
        entries: [],
        window: { offset: 0, total: 0, hasOlder: false, head: null },
        summary: { todos: null, tokenUsage: null },
      });
    }
  });

  it('serves a persisted tail as light entries aligned to a turn, with the summary of the whole log', async () => {
    const server = await app();
    const response = await server.inject({ method: 'GET', url: '/api/sessions/s1/logs/window?tail=3' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(response.json()).toEqual({
      sessionId: 'agent-1',
      seq: 17,
      // The last 3 entries start inside the third turn, so the window starts at its user message.
      entries: [userEntry(8), lightTool(9), lightTool(10), answerEntry(11)],
      window: { offset: 8, total: 12, hasOlder: true, head: null },
      summary: { todos: [{ content: 'Ship it', status: 'in_progress' }], tokenUsage: { totalTokens: 900, modelContextWindow: 200_000 } },
    });

    const older = await server.inject({ method: 'GET', url: '/api/sessions/s1/logs/window?before=8&limit=2' });
    expect(older.json()).toMatchObject({
      seq: 17,
      entries: [userEntry(4), lightTool(5), lightTool(6), answerEntry(7)],
      window: { offset: 4, total: 12, hasOlder: true, head: null },
    });
    const first = await server.inject({ method: 'GET', url: '/api/sessions/s1/logs/window?before=4' });
    expect(first.json().window).toEqual({ offset: 0, total: 12, hasOlder: false, head: null });
    expect(first.json().entries.map((entry: NormalizedEntry) => entry.id)).toEqual(['u0', 't1', 'todo', 'tokens']);
  });

  it('caches the tail per stored version and tail size, and pages reuse the parsed log', async () => {
    const server = await app();
    const tail = async (size: number) => (await server.inject({ method: 'GET', url: `/api/sessions/s1/logs/window?tail=${size}` })).payload;

    const first = await tail(3);
    expect(snapshotReads()).toBe(1);
    expect(await tail(3)).toBe(first);
    // Another size and an older page come from the parsed copy: no second read.
    expect(JSON.parse(await tail(6)).window.offset).toBe(4);
    await server.inject({ method: 'GET', url: '/api/sessions/s1/logs/window?before=8' });
    expect(snapshotReads()).toBe(1);
    expect(vi.mocked(toLightEntry)).toHaveBeenCalledTimes(4 + 8 + 8);
    // Cached answers are not rebuilt.
    vi.mocked(toLightEntry).mockClear();
    expect(await tail(3)).toBe(first);
    expect(await tail(6)).not.toBe(first);
    expect(vi.mocked(toLightEntry)).not.toHaveBeenCalled();

    // A new write (new updatedAt) replaces the cached answers.
    stored.entries.push(userEntry(12), answerEntry(13));
    row = { logSnapshot: JSON.stringify({ ...stored, seq: 19 }), updatedAt: new Date(2_000) };
    const changed = JSON.parse(await tail(3));
    expect(snapshotReads()).toBe(2);
    expect(changed.seq).toBe(19);
    // The last 3 entries (11..13) start in the turn opened at 8.
    expect(changed.window).toEqual({ offset: 8, total: 14, hasOlder: true, head: null });
    expect(JSON.parse(await tail(3))).toEqual(changed);
    expect(snapshotReads()).toBe(2);
  });

  it('reads a live session from its MsgStore, light-mapping only the window and the head', async () => {
    // One turn longer than the cap: the window starts inside it and carries its user message as head.
    const entries: NormalizedEntry[] = [userEntry(0), answerEntry(1), userEntry(2)];
    while (entries.length < LOG_WINDOW_CAP + 200) entries.push(toolEntry(entries.length));
    const store = sessionMsgStoreManager.create('live-1');
    store.restoreFromSnapshot({ sessionId: 'agent-live', seq: 7, entries: structuredClone(entries) });
    store.pushPatch([{ op: 'add', path: `/entries/${entries.length}`, value: answerEntry(entries.length) as never }]);
    const total = entries.length + 1;
    const shared = store.getSnapshot().entries;
    const original = structuredClone(shared);
    const server = await app();

    const response = await server.inject({ method: 'GET', url: '/api/sessions/live-1/logs/window?tail=300' });
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body.seq).toBe(8);
    expect(body.sessionId).toBe('agent-live');
    expect(body.window).toEqual({ offset: total - LOG_WINDOW_CAP, total, hasOlder: true, head: { index: 2, entry: userEntry(2) } });
    expect(body.entries).toHaveLength(LOG_WINDOW_CAP);
    expect(body.entries[0]).toEqual(lightTool(total - LOG_WINDOW_CAP));
    expect(body.entries.at(-1)).toEqual(answerEntry(total - 1));
    expect(vi.mocked(toLightEntry)).toHaveBeenCalledTimes(LOG_WINDOW_CAP + 1);

    // The store's entries are the same objects, unchanged and complete.
    const after = store.getSnapshot().entries;
    expect(after).toHaveLength(total);
    after.forEach((entry, index) => expect(entry).toBe(shared[index]));
    expect(after).toEqual(original);
    expect(after[total - LOG_WINDOW_CAP].content).toBe(output);
    expect(after[total - LOG_WINDOW_CAP].metadata?.toolContent).toEqual([{ type: 'text', text: 'dup' }]);
    // No stored log is read for a live session.
    expect(snapshotReads()).toBe(0);
  });

  it('leaves the existing log routes byte-for-byte unchanged', async () => {
    const server = await app();
    const read = async (url: string) => {
      const response = await server.inject({ method: 'GET', url });
      return { status: response.statusCode, type: response.headers['content-type'], payload: response.payload };
    };
    const urls = ['/api/sessions/s1/logs', '/api/sessions/s1/logs?view=light', `/api/sessions/s1/logs/entries?entries=t5:${output.length}`];

    const before = await Promise.all(urls.map(read));
    expect(before[0].payload).toBe(JSON.stringify(stored));
    expect(before[1].payload).toBe(JSON.stringify(toLightConversation(stored)));
    expect(JSON.parse(before[2].payload)).toEqual({ entries: [{ id: 't5', length: output.length, content: output }] });

    for (const query of ['tail=3', 'tail=300', 'before=8', 'before=4&limit=1']) {
      await server.inject({ method: 'GET', url: `/api/sessions/s1/logs/window?${query}` });
    }
    expect(await Promise.all(urls.map(read))).toEqual(before);
    // The light view is still served from its cache next to the cached tails.
    const reads = snapshotReads();
    expect(await read('/api/sessions/s1/logs?view=light')).toEqual(before[1]);
    expect(snapshotReads()).toBe(reads);
  });
});
