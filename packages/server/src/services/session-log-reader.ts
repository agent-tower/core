/**
 * Read paths for a session's conversation log that avoid repeating the
 * expensive work of loading, parsing and re-serializing a multi-MB snapshot.
 *
 * - Live sessions are read from their in-memory MsgStore, as before.
 * - Persisted snapshots (`Session.logSnapshot`) are versioned by
 *   `Session.updatedAt`, which changes whenever the snapshot is written. The
 *   light view and the translation block index of a persisted snapshot are
 *   cached per version, so reopening a task or polling its translations no
 *   longer parses the whole log. The millisecond version is enough because
 *   the snapshot is written only while the session's MsgStore exists
 *   (`SessionManager.persistSnapshot`), the store is released after the final
 *   write, and this cache is consulted only when no store exists: a cached
 *   version always holds the last write of a turn.
 * - Full tool outputs for the light view's omitted entries come from a
 *   short-lived parsed copy, so expanding several items in a row parses once.
 * - Log windows (`GET /sessions/:id/logs/window`, see output/log-window.ts)
 *   slice the live snapshot, or the parsed copy of a persisted one. A
 *   persisted tail answer is cached per version and tail size like the light
 *   view; older pages reuse the parsed copy while it lives.
 *
 * Callers pass the database client (the global one, a service's injected
 * one or an interactive transaction); the reader never imports one itself.
 */
import {
  getTranslationTextBlocks,
  isTranslatableMessageType,
  type TranslationTextBlock,
} from '@agent-tower/shared';
import { sessionMsgStoreManager, type MsgStore } from '../output/msg-store.js';
import { findEntryContents, toLightConversation, type LogEntryContent, type LogEntryContentRequest } from '../output/log-view.js';
import { buildLogWindow, type LogWindowRequest } from '../output/log-window.js';
import type { NormalizedConversation, NormalizedEntry } from '../output/types.js';
import type { Prisma } from '@prisma/client';

/** A Prisma client or an interactive transaction's client. */
export type SessionLogDb = Pick<Prisma.TransactionClient, 'session'>;

/** Characters of cached light views, tail windows and block text kept across all sessions. */
const PERSISTED_CACHE_CHAR_BUDGET = 24 * 1024 * 1024;
/** Tail sizes cached per session version; clients use one or two. */
const PERSISTED_TAIL_SIZES = 4;
/** Parsed snapshots kept for entry-content reads and older log pages. */
const PARSED_CACHE_SIZE = 2;
const PARSED_CACHE_TTL_MS = 60_000;

export interface TranslationBlockIndex {
  /** Paragraph-level blocks by `JSON.stringify([turnId, blockId])`. */
  blocks: Map<string, TranslationTextBlock>;
  /** Parent text blocks by `JSON.stringify([turnId, blockId])`. */
  parents: Set<string>;
}

interface PersistedCacheEntry {
  version: number;
  light?: string;
  blockIndex?: TranslationBlockIndex;
  /** Serialized tail windows by tail size, least recently used first. */
  tails?: Map<number, string>;
  chars: number;
}

interface ParsedEntry {
  version: number;
  conversation: NormalizedConversation;
  usedAt: number;
  /** Drops the entry once it has not been used for `PARSED_CACHE_TTL_MS`. */
  expiry?: ReturnType<typeof setTimeout>;
}

type LogVersionRow = { updatedAt: Date };
type PersistedLoad = Promise<{ version: number; conversation: NormalizedConversation } | null>;

function sessionTextBlock(entry: NormalizedEntry) {
  const block = entry?.metadata?.textBlock;
  return entry && isTranslatableMessageType(entry.entryType) && block?.semanticType === entry.entryType ? block : undefined;
}

export function buildTranslationBlockIndex(conversation: NormalizedConversation): TranslationBlockIndex {
  const blocks = new Map<string, TranslationTextBlock>();
  const parents = new Set<string>();
  for (const entry of Array.isArray(conversation.entries) ? conversation.entries : []) {
    const lifecycle = sessionTextBlock(entry);
    if (!lifecycle) continue;
    parents.add(JSON.stringify([lifecycle.turnId, lifecycle.blockId]));
    for (const block of getTranslationTextBlocks(entry.content, lifecycle)) {
      blocks.set(JSON.stringify([block.turnId, block.blockId]), block);
    }
  }
  return { blocks, parents };
}

function blockIndexChars(index: TranslationBlockIndex): number {
  let chars = 0;
  for (const block of index.blocks.values()) chars += block.content.length + 64;
  return chars + index.parents.size * 64;
}

function tailChars(tails: Map<number, string> | undefined): number {
  let chars = 0;
  for (const json of tails?.values() ?? []) chars += json.length;
  return chars;
}

/** Corrupt snapshots read as empty, matching the previous route behavior. */
function parseSnapshot(text: string): NormalizedConversation {
  try {
    const parsed = JSON.parse(text) as NormalizedConversation;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) return { entries: [], seq: 0 };
    if (typeof parsed.seq !== 'number') parsed.seq = 0;
    return parsed;
  } catch {
    return { entries: [], seq: 0 };
  }
}

export class SessionLogReader {
  private readonly persisted = new Map<string, PersistedCacheEntry>();
  private persistedChars = 0;
  private readonly parsed = new Map<string, ParsedEntry>();
  private readonly liveBlocks = new WeakMap<MsgStore, { seq: number; index: TranslationBlockIndex }>();
  /** In-flight snapshot loads per client, so concurrent reads parse once. */
  private loads = new WeakMap<SessionLogDb, Map<string, PersistedLoad>>();

  /** `null` when the session does not exist. */
  async readLogView(db: SessionLogDb, sessionId: string, view: 'full' | 'light'): Promise<
    | null
    | { kind: 'object'; value: NormalizedConversation }
    | { kind: 'json'; value: string }
  > {
    const row = await this.versionRow(db, sessionId);
    if (!row) return null;
    const store = sessionMsgStoreManager.get(sessionId);
    if (store) {
      const snapshot = store.getSnapshot();
      return { kind: 'object', value: view === 'light' ? toLightConversation(snapshot) : snapshot };
    }
    const version = row.updatedAt.getTime();
    if (view === 'light') {
      const cached = this.persistedEntry(sessionId, version);
      if (cached?.light !== undefined) return { kind: 'json', value: cached.light };
    }
    const loaded = await this.loadPersisted(db, sessionId);
    if (!loaded) return { kind: 'object', value: { entries: [], seq: 0 } };
    if (view === 'full') return { kind: 'object', value: loaded.conversation };
    const light = JSON.stringify(toLightConversation(loaded.conversation));
    this.storePersisted(sessionId, loaded.version, { light });
    return { kind: 'json', value: light };
  }

  /** Full contents of light-view entries; `null` when the session does not exist. */
  async readEntryContents(db: SessionLogDb, sessionId: string, requests: LogEntryContentRequest[]): Promise<LogEntryContent[] | null> {
    const row = await this.versionRow(db, sessionId);
    if (!row) return null;
    const store = sessionMsgStoreManager.get(sessionId);
    if (store) return findEntryContents(store.getSnapshot().entries, requests);
    const parsed = this.useParsed(sessionId, row.updatedAt.getTime());
    if (parsed) return findEntryContents(parsed.conversation.entries, requests);
    const loaded = await this.loadPersisted(db, sessionId);
    if (!loaded) return [];
    return findEntryContents(loaded.conversation.entries, requests);
  }

  /**
   * One log window as JSON; `null` when the session does not exist. A session
   * with neither a live store nor a stored log answers an empty window.
   */
  async readLogWindow(db: SessionLogDb, sessionId: string, request: LogWindowRequest): Promise<string | null> {
    const row = await this.versionRow(db, sessionId);
    if (!row) return null;
    const store = sessionMsgStoreManager.get(sessionId);
    // `getSnapshot()` copies only the entries array; buildLogWindow maps the
    // window alone and leaves the shared entry objects untouched.
    if (store) return JSON.stringify(buildLogWindow(store.getSnapshot(), request));

    const version = row.updatedAt.getTime();
    const tail = request.kind === 'tail' ? request.size : undefined;
    if (tail !== undefined) {
      const cached = this.persistedTail(sessionId, version, tail);
      if (cached !== undefined) return cached;
    }
    const source = this.useParsed(sessionId, version) ?? await this.loadPersisted(db, sessionId);
    if (!source) return JSON.stringify(buildLogWindow({ entries: [], seq: 0 }, request));
    const json = JSON.stringify(buildLogWindow(source.conversation, request));
    if (tail !== undefined) this.storePersisted(sessionId, source.version, { tail: { size: tail, json } });
    return json;
  }

  /**
   * Translation blocks of the current transcript, or `null` when the session
   * has neither a live store nor a persisted snapshot.
   */
  async readTranslationBlocks(db: SessionLogDb, sessionId: string): Promise<TranslationBlockIndex | null> {
    const store = sessionMsgStoreManager.get(sessionId);
    if (store) {
      const snapshot = store.getSnapshot();
      const seq = typeof snapshot.seq === 'number' ? snapshot.seq : -1;
      const cached = this.liveBlocks.get(store);
      if (cached && cached.seq === seq && seq >= 0) return cached.index;
      const index = buildTranslationBlockIndex(snapshot);
      this.liveBlocks.set(store, { seq, index });
      return index;
    }
    const row = await this.versionRow(db, sessionId);
    if (!row) return null;
    const cached = this.persistedEntry(sessionId, row.updatedAt.getTime());
    if (cached?.blockIndex) return cached.blockIndex;
    const loaded = await this.loadPersisted(db, sessionId);
    if (!loaded) return null;
    const blockIndex = buildTranslationBlockIndex(loaded.conversation);
    this.storePersisted(sessionId, loaded.version, { blockIndex });
    return blockIndex;
  }

  /** Test hook and memory release. */
  clear(): void {
    this.persisted.clear();
    this.persistedChars = 0;
    for (const sessionId of [...this.parsed.keys()]) this.dropParsed(sessionId);
    this.loads = new WeakMap();
  }

  private async versionRow(db: SessionLogDb, sessionId: string): Promise<LogVersionRow | null> {
    return db.session.findUnique({ where: { id: sessionId }, select: { updatedAt: true } });
  }

  /**
   * Loads and parses `logSnapshot`. `null`: no snapshot. Concurrent reads
   * through the same client share one load; a transaction never shares the
   * global client's load, so it sees its own view of the row.
   */
  private loadPersisted(db: SessionLogDb, sessionId: string): PersistedLoad {
    let pendingLoads = this.loads.get(db);
    if (!pendingLoads) {
      pendingLoads = new Map();
      this.loads.set(db, pendingLoads);
    }
    const pending = pendingLoads.get(sessionId);
    if (pending) return pending;
    const loads = pendingLoads;
    const load: PersistedLoad = (async () => {
      const row = await db.session.findUnique({
        where: { id: sessionId },
        select: { logSnapshot: true, updatedAt: true },
      });
      if (!row?.logSnapshot) return null;
      const version = row.updatedAt.getTime();
      const conversation = parseSnapshot(row.logSnapshot);
      this.rememberParsed(sessionId, version, conversation);
      return { version, conversation };
    })().finally(() => {
      if (loads.get(sessionId) === load) loads.delete(sessionId);
    });
    loads.set(sessionId, load);
    return load;
  }

  private rememberParsed(sessionId: string, version: number, conversation: NormalizedConversation): void {
    const now = Date.now();
    for (const [id, entry] of this.parsed) {
      if (now - entry.usedAt > PARSED_CACHE_TTL_MS) this.dropParsed(id);
    }
    this.dropParsed(sessionId);
    const entry: ParsedEntry = { version, conversation, usedAt: now };
    this.parsed.set(sessionId, entry);
    while (this.parsed.size > PARSED_CACHE_SIZE) {
      const oldest = this.parsed.keys().next().value as string;
      this.dropParsed(oldest);
    }
    this.armParsedExpiry(sessionId, entry);
  }

  /** The parsed copy of this version, if still held; each use extends its life. */
  private useParsed(sessionId: string, version: number): ParsedEntry | undefined {
    const entry = this.parsed.get(sessionId);
    if (!entry || entry.version !== version) return undefined;
    entry.usedAt = Date.now();
    this.armParsedExpiry(sessionId, entry);
    return entry;
  }

  /**
   * (Re)starts the entry's expiry timer, so a copy that stays in use (paging
   * through an old conversation) is released one TTL after its last use
   * rather than at the next parse of another session.
   */
  private armParsedExpiry(sessionId: string, entry: ParsedEntry): void {
    if (entry.expiry) clearTimeout(entry.expiry);
    entry.expiry = setTimeout(() => {
      if (this.parsed.get(sessionId) === entry && Date.now() - entry.usedAt >= PARSED_CACHE_TTL_MS) this.dropParsed(sessionId);
    }, PARSED_CACHE_TTL_MS + 1000);
    entry.expiry.unref?.();
  }

  private dropParsed(sessionId: string): void {
    const entry = this.parsed.get(sessionId);
    if (!entry) return;
    if (entry.expiry) clearTimeout(entry.expiry);
    this.parsed.delete(sessionId);
  }

  private persistedTail(sessionId: string, version: number, size: number): string | undefined {
    const tails = this.persistedEntry(sessionId, version)?.tails;
    const json = tails?.get(size);
    if (tails && json !== undefined) {
      // Refresh LRU order among the version's tail sizes.
      tails.delete(size);
      tails.set(size, json);
    }
    return json;
  }

  private persistedEntry(sessionId: string, version: number): PersistedCacheEntry | undefined {
    const entry = this.persisted.get(sessionId);
    if (!entry) return undefined;
    if (entry.version !== version) {
      this.dropPersisted(sessionId);
      return undefined;
    }
    // Refresh LRU order.
    this.persisted.delete(sessionId);
    this.persisted.set(sessionId, entry);
    return entry;
  }

  private storePersisted(
    sessionId: string,
    version: number,
    value: { light?: string; blockIndex?: TranslationBlockIndex; tail?: { size: number; json: string } },
  ): void {
    let entry = this.persisted.get(sessionId);
    if (entry && entry.version !== version) {
      // A newer write may already be cached; never let an older read replace it.
      if (entry.version > version) return;
      this.dropPersisted(sessionId);
      entry = undefined;
    }
    if (!entry) entry = { version, chars: 0 };
    this.persistedChars -= entry.chars;
    if (value.light !== undefined) entry.light = value.light;
    if (value.blockIndex !== undefined) entry.blockIndex = value.blockIndex;
    if (value.tail !== undefined) {
      const tails = entry.tails ?? (entry.tails = new Map());
      tails.delete(value.tail.size);
      tails.set(value.tail.size, value.tail.json);
      while (tails.size > PERSISTED_TAIL_SIZES) tails.delete(tails.keys().next().value as number);
    }
    entry.chars = (entry.light?.length ?? 0)
      + (entry.blockIndex ? blockIndexChars(entry.blockIndex) : 0)
      + tailChars(entry.tails);
    this.persisted.delete(sessionId);
    this.persisted.set(sessionId, entry);
    this.persistedChars += entry.chars;
    while (this.persistedChars > PERSISTED_CACHE_CHAR_BUDGET && this.persisted.size > 1) {
      const oldest = this.persisted.keys().next().value as string;
      if (oldest === sessionId) break;
      this.dropPersisted(oldest);
    }
  }

  private dropPersisted(sessionId: string): void {
    const entry = this.persisted.get(sessionId);
    if (!entry) return;
    this.persistedChars -= entry.chars;
    this.persisted.delete(sessionId);
  }
}

export const sessionLogReader = new SessionLogReader();
