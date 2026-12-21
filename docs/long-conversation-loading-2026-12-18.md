# Opening tasks with long conversations (proposal, 2026-12-18)

Status: **plan agreed by the owner on 2026-12-18 (section 9); nothing implemented yet.** Task `2951169d`, worktree `at/caa83c1f`
(base `5d561d8`). All measurements below were taken on 2026-12-18 on the production host,
read-only (database opened with `mode=ro`, journal read with `journalctl`).

## 1. Summary

A task shows one long-lived agent session. That session's whole conversation is stored as one
JSON text (`Session.logSnapshot`) and every open sends all of it to the browser, only shortened
by the light view of 2026-11-19 (`9593a8d`, live since 0.7.6-beta.1). The screen shows only the
last few messages, and older turns are folded anyway.

Sessions now live across many turns, so this one text keeps growing. The largest is 18.45 MB
with 10,516 entries. The cost of opening a task, saving a running task and starting a new turn
therefore grows with the whole history, forever.

Proposal, in one sentence: **make every cost depend on what is on screen or what changed,
never on the length of the history.**

1. **Last page first.** Open with the end of the conversation (a few hundred entries, aligned to
   a turn) plus a small summary. Older turns load when the user scrolls up. Live updates keep
   working. No data migration.
2. **Store the conversation in pages.** One row per entry instead of one text per session.
   Saving writes only the entries that changed, and reading the end reads only the end.
   Old conversations keep working as they are; one switches to rows only when it continues,
   so upgrading needs no conversion (5.2.1, 5.2.2).
3. Optional later: an **outline** of old turns (question, "worked N steps" line, final answer),
   if users often scroll far back.

## 2. How it works today and why it became slow

### 2.1 The mechanism and its original purpose

| Date | Commit | What it introduced |
|---|---|---|
| 2026-02-06 | `cc972c1` | `MsgStore` and JSON patches, adapted from vibe-kanban. One document `{ entries: [...] }` per session; parsers append entries at increasing indices and patch them in place. |
| 2026-02-09 | `3a832ae` | `Session.logSnapshot` and `GET /sessions/:id/logs`, so that "the log comes back after a page refresh". Written when the agent process exits. |
| 2026-02-11 | `57dc716` | Snapshot restore "for session continuity": a later turn of the same session restores the store from the stored text. |
| 2026-02-13 | `4070b0c` | Debounced, serialized snapshot writes (today the 15 s checkpoint). |
| 2026-11-19 | `9593a8d` | Light view (long tool outputs shortened, loaded on expand), metadata patches, snapshot cache. |

The single text was a good fit for one-shot sessions of a few hundred KB. Once sessions
continued across turns, wake-ups and follow-ups, one session became the whole life of a task.

### 2.2 Where the whole history is paid for

| When | What happens | Cost for an 18 MB log (measured, section 3) |
|---|---|---|
| Opening a task | Server parses the text (or uses its light-view cache), builds the light view, serializes it. Browser downloads it, parses it, converts all entries, splits all turns, builds all rows. | Server 0.1–1 s typical, up to 19 s. Transfer 0.4–1.2 MB compressed. |
| Every patch while a long task runs | The browser converts all entries and rebuilds the turn model for the whole history on each patch (`useNormalizedLogs`, `LogStream`). | Grows with the entry count (not measured). |
| Every 15 s while a task runs | `persistSnapshot` serializes the whole document, hashes it and writes it to SQLite. | About 1.1 s of blocked server per checkpoint (0.6–0.7 s serialize + 0.4 s SHA-256), plus the write. |
| Every new turn after the store was released | The server parses the whole text to restore the store. | 0.2 s parse plus reading 18 MB through Prisma. |
| Returning to a finished task | The browser downloads the whole light view again; it kept at most the last 500 entries (`truncateSession`). | One full light download per return. |
| Other readers | Visualizations parse the whole text to read one field (`sessionId`); commit messages, artifacts, translation recovery and the team scheduler also read the whole text. | One full parse each. |
| ACP history reload (rare) | `replace /entries` sends the merged full history (not light) to every connected browser. | Up to the full log size per browser. |

## 3. Evidence (2026-12-18)

**Stored logs.** 1,631 sessions hold 386 MB of logs: median 6 KB, p90 323 KB, p99 5.1 MB,
max 18.45 MB. On 2026-11-16 the maximum was 5.17 MB (2,866 entries).

| Session | Stored | Entries | Turns | Light view | Light, gzip | Last 500 entries, gzip |
|---|---:|---:|---:|---:|---:|---:|
| `d06d52c3` | 18.45 MB | 4,923 | 54 | 2.41 MB | 0.51 MB | 61 KB |
| `eec6a2a8` | 18.01 MB | 10,516 | 128 | 4.53 MB | 1.20 MB | 67 KB |
| `7b90ae4c` | 13.98 MB | 8,449 | 132 | 3.96 MB | 1.14 MB | 63 KB |
| `859a1f8d` | 11.19 MB | 3,110 | 59 | 1.70 MB | 0.38 MB | 61 KB |
| `5d250745` | 10.86 MB | 6,155 | 67 | 3.15 MB | 0.88 MB | 74 KB |

Tool entries are 87–98% of the stored bytes. "Turns" counts user messages. The light view was
recomputed with the server's rules (`output/log-view.ts`); gzip level 6 stands in for Caddy's
zstd/gzip.

**What the screen needs.** A finished turn renders as the user message, one "processed"
summary row and the final answer; its steps are folded and never mounted (`buildTurnModel`).
An outline of the whole conversation in that shape, with the last turn in full, is 218 KB
(62 KB gzip) for `d06d52c3` and 441 KB (128 KB gzip) for `eec6a2a8`.

**Server time for log reads** (journal 2026-12-11 to 2026-12-18, Fastify `responseTime`, which
ends when the response is handed to Caddy and excludes the trip to the browser):

| Session | Reads in 7 days | p50 | max |
|---|---:|---:|---:|
| `d06d52c3` | 15 | 512 ms | 4.7 s |
| `7b90ae4c` | 203 | 386 ms | 18.2 s |
| `859a1f8d` | 176 | 115 ms | 19.4 s |
| `5d250745` | 9 | 1.1 s | 5.5 s |

The large logs are read often: up to 12 times in one hour (opens, reconnects and reloads together).

**CPU cost on this host** (Node 24, isolated process, `nice`, best of three):

| Step | `d06d52c3` (4,923 entries) | `eec6a2a8` (10,516 entries) |
|---|---:|---:|
| `JSON.parse` of the stored text | 200 ms | 204 ms |
| Serialize the light view | 92 ms | 107 ms |
| Serialize the full document (checkpoint) | 707 ms | 612 ms |
| SHA-256 of it (checkpoint) | 412 ms | 413 ms |
| Last 500 entries: slice, light view, serialize | 2 ms | 1 ms |

**Event loop.** Of 9,741 minutes since 2026-12-11, 1,400 had a stall over 1 s and 82 over 5 s
(`[runtime-metrics]`). These are not yet attributed; process starts and other work also block.
The checkpoint cost above makes long running sessions a likely contributor.

**Browser.** No new browser measurement was made (a production web build needs about 3.7 GB and
the host had 2.5 GB available). The A/B of 2026-11-19 at 450 ms latency and 375 KB/s measured the
first log row at 1.6 s for a 30 KB log and 3.7 s for a 421 KB log with the app open. Today's
largest light views are 0.9–1.2 MB compressed, so an open of several more seconds on that link is
an **estimate**, not a measurement.

## 4. Goals and constraints

- Opening any task costs about the same, however long its history: bounded bytes, bounded
  server work, bounded browser work.
- A running task's save costs depend on what changed, not on the history.
- Keep today's behaviour: live streaming, turn folding, durations, todos, token usage, delivery
  bubbles, translations, expanding tool outputs, mobile and desktop views, the agent session panel.
- Keep the patch contract (`docs/perf-p0-2-conversation-patch-contract.md`): seven patch shapes,
  appends at increasing indices, unknown shapes fall back to a reload.
- No data loss: any storage change starts with a backup and keeps a way back.
- The host is production with little free memory (no swap) and 9.4 GB of free disk.

## 5. Proposed design

### 5.1 Step 1: last page first (protocol and browser; no migration)

This section was finalized for implementation on 2026-12-18 (update 1). Data behind the sizes:
turns have p50 12, p90 116, p99 494 and at most 1,650 entries (one turn above 1,500 in all
stored logs); a window of 300 entries aligned to a turn start has p50 357, p90 589 and at most
1,437 entries for the 43 logs with more than 1,000 entries.

**Server.** A new route next to the existing ones, light entries only:

- `GET /sessions/:id/logs/window?tail=300` returns the end of the conversation.
- `GET /sessions/:id/logs/window?before=<offset>&limit=300` returns the page that ends just
  before `offset`.
- `tail` and `limit` accept 1–1,000; `before` is an integer 0 or more; `tail` and `before` are
  mutually exclusive. Invalid input is a 400, an unknown session a 404.
- The answer keeps the document's top-level fields (`seq`, `sessionId`) and adds:
  `entries` (light entries `[offset, end)`), `window: { offset, total, hasOlder, head }` and
  `summary: { todos, tokenUsage }`.
- **Alignment.** The page starts at the last user message (`user_message` or `user_feedback`) at
  or before `end - size`, so turns are not cut. If that makes the page longer than a cap of 2,000
  entries, it starts at `end - 2000` instead, inside a turn, and `head` carries that turn's user
  message (`{ index, entry }`) so the browser can still show the turn's question and duration.
  Otherwise `head` is `null`.
- **Summary.** `todos` is the latest meaningful todo list of the whole conversation (same rule as
  `use-todos.ts`), `tokenUsage` the latest token usage with `totalTokens > 0`. Both are `null`
  when absent.
- Live sessions slice the in-memory snapshot before building light entries (O(window), 1–2 ms
  instead of about 100 ms). Persisted sessions parse once per stored version; the tail answer is
  cached as a small string per version, and older pages reuse the short-lived parsed copy.
- The existing `GET /sessions/:id/logs` (full and light) and `GET /sessions/:id/logs/entries`
  stay unchanged for other callers, older browser tabs and tests.

**Browser.** The session log store keeps the window: `entries` plus `window` and `summary`.
A conversation without `window` is a whole document, as today (offset 0).

- Patches keep absolute indices. An index at or above `offset` applies at `index - offset`; an
  append at the end extends the window and `total`. `replace` and `add .../metadata` below the
  window are skipped, because that part is not loaded. An insert below the window, a
  `replace /entries` (ACP history reload) or any unknown shape reloads the window, as unknown
  shapes already do today.
- Scrolling near the top loads the previous page and keeps the first visible row in place. A
  small row at the top shows "loading earlier messages" or a retry after a failure.
- Skipped below-window patches that arrive while an older page is in flight are replayed onto it
  when their `seq` is newer than the page's.
- A fresh tail window (reconnect, end-of-turn revalidation, return to the task) keeps the cached
  older pages when it is contiguous with them, so reading old history is not interrupted.
- The `head` entry is shown in front of the window until an older page covers it.
- Todos come from the window, else `summary.todos`; token usage from the window, else
  `summary.tokenUsage`, else the stored session value; the activity cursor from the window
  including `head`.
- Delivery bubbles older than the first loaded entry are not inserted while older pages exist.
- Translation overlays are shown for the loaded turns; the overlay read itself is already bounded.
- Per-patch work in the browser becomes proportional to the window, not the history.

Not in update 1: a "has anything changed?" check for returning visits (`sinceSeq`) and an epoch
for crash-restored sequences. A returning visit downloads the tail window again, which is now
about 60–75 KB.

**Expected effect (estimate).** The first download for the five largest sessions drops from
0.4–1.2 MB to 60–75 KB compressed, and the browser handles a few hundred entries instead of up to
10,516. The first log row should then behave like the small 30 KB case of the November A/B. To be
confirmed by measurement (section 8).

### 5.2 Step 2: store the conversation in pages (server storage)

- Two new tables, one row per entry: `SessionLogEntry(sessionId, idx, entry JSON, light JSON,
  isUserMessage)`, primary key `(sessionId, idx)`, and a header row `SessionLog(sessionId, format,
  entryCount, seq, epoch, latest todos, agent session ID)`. A session without a header row is in the
  old format. The existing `Session` table is not altered, so an upgrade never rewrites it.
- The store records which indices each patch touched. The 15 s checkpoint writes only those rows
  and the header, in one transaction with the status. No whole-document serialization or hash.
- Windows, pages and single entries become indexed range reads. Single entries are addressed by
  index, which also removes the duplicate entry ID problem of today's entry reads.
- Readers that parse the whole text today switch to what they need: header fields
  (visualization, agent session ID), the last entries (commit message), ranges (artifacts,
  translation recovery, team scheduler). A whole read remains possible for rare cases such as the
  ACP history merge.
- A new turn restores the store from the rows. In a first version the store still holds the
  whole history in memory while a turn runs (as today); a lazy store that keeps only the tail is
  a possible later change.
- Existing conversations are converted as described in 5.2.1.

#### 5.2.1 Existing conversations

**Checked on 2026-12-18** (read-only script over every stored log, counts only):

| Check | Result |
|---|---|
| Stored logs that parse as JSON with an `entries` array | 1,633 of 1,633 (none broken) |
| Entries that are not objects or have no `id` | 0 |
| Logs that split into one string per entry and rebuild to the identical text | 1,633 of 1,633 |
| Top-level fields besides `entries` | `seq` (all), `sessionId` (1,632) |
| Entries in total (rows the new table would get) | 186,553; largest log 10,516 |
| Logs where several entries share an ID | 109 logs, 24,074 entries |
| Sessions running during the check | 3 |
| CPU for parsing, splitting and rebuilding all logs | about 40 s in total on this host |

Consequences for the design:

- Rows are keyed by position `(sessionId, idx)`, never by entry ID.
- The session header keeps `seq` and `sessionId` (the agent's own session ID).
- Entry contents do not change, so everything that points into a conversation keeps working:
  translations (`turnId`/`blockId` in the entry), delivery bubbles (`deliveryId`), artifacts
  (`messageId`) and the ACP history boundary (entry ID).

Conversion rules:

1. **Backup first on this server.** Before deploying, a consistent copy of `data.db` (`VACUUM INTO`
   or the SQLite backup API; 526 MB today), kept until the old column is cleared. Other
   installations: 5.2.2, item 7.
2. **One conversation per transaction.** Write its rows, rebuild the document from them, compare
   with the old text (the check above), and set the format flag in the same transaction. A crash
   leaves a conversation entirely old or entirely new; an unfinished conversion is simply retried
   the next time. A conversation that fails the comparison stays in the old format and is still
   readable.
3. **Only when it continues.** A conversation is converted when it is resumed for a new turn,
   right after the old text is read and before the turn writes anything, so no other write can
   interfere. Conversations nobody continues stay in the old format
   and are read by the old reader (today's code). A background sweep of the rest is optional and
   not needed for correctness.
4. **One reader.** All code that reads `logSnapshot` today (session manager, log reader, commit
   message, artifacts, visualization, translation recovery, team scheduler) goes through one
   reader that uses rows when the flag is set and the old text otherwise. A test fails if anything
   else reads the column.
5. **A real way back.** The old version reads only the old text. During the first releases, the end
   of each turn also refreshes the old text of converted conversations (once per turn, not every
   15 s), so going back loses nothing. A later release drops that write and clears the old text of
   converted conversations.
6. **Disk.** A converted conversation keeps its old text until a later release clears it, so the
   database grows by the size of the converted logs (at most about 400 MB here; 9.4 GB is free).
   Clearing the old text frees space that SQLite reuses; shrinking the file with `VACUUM` is
   optional and needs free disk of about the database size.
7. **Other installations** follow the same rules; see 5.2.2.

#### 5.2.2 Upgrading directly from any older version

How upgrades work today (verified in the code on 2026-12-18):

- At startup `synchronizeDatabaseSchema` (`utils/database-schema.ts`) runs the bundled
  `prisma db push` against the user's database. It only applies changes without data loss and
  never approves Prisma's data-loss warnings, so a destructive schema change would stop the start.
- Then `runStartupDataMigrations` (`services/database-maintenance.service.ts`) runs numbered data
  migrations (`AppSettings.dataMigrationVersion`, currently 2) in one transaction, so a user who
  skips versions runs all pending ones in order.
- No backup of `data.db` is made before either step.

What the new version does for a user coming from any older version:

1. The schema sync only adds the two new, empty tables. No existing table or row changes, and the
   old `logSnapshot` column is never dropped automatically.
2. Nothing is converted at startup: no long job, no waiting, no manual command.
3. Old conversations open through the old reader with the same tolerant parsing as today
   (`parseSnapshot`: unreadable text shows as empty instead of failing), so whatever opens today
   still opens. Step 1's window works on both formats.
4. A conversation switches to rows when it continues, after the rebuild check of 5.2.1. A failed
   check keeps it in the old format, which also covers data shapes that this server's check could
   not see (other installations may hold logs from early 2026 versions).
5. Browser tabs that stay open across the upgrade keep working: the existing full and light log
   routes and the patch format stay unchanged.
6. Going back to an older version: during the first releases the end of each turn also refreshes
   the old text (rule 5 of 5.2.1), so the old version sees every conversation complete.
7. Optional insurance: a one-time copy of `data.db` at the first start of the new version when free
   disk allows, reported in the log. Not required, because nothing old is overwritten.

**Expected effect.** No 1-second freeze every 15 s per long running task (a running task has
always been converted when its turn started); the database write per checkpoint shrinks from the
whole log to the changed entries; opening a converted conversation no longer parses the whole log.
Conversations still in the old format are parsed once when opened and then served from the cache,
as today.

### 5.3 Optional step 3: outline of older turns

Send older turns the way the screen shows them (question, "processed" line with counts and
duration, final answer) and load a turn's steps when it is unfolded. The whole conversation then
scrolls without loading pauses, at 62–128 KB compressed for today's largest sessions. The browser
would build turns from server-provided outlines instead of from entries, a larger change.
Recommended only if long scrolls into old history are common.

## 6. Alternatives considered

| Option | Why not first |
|---|---|
| Tune the current path (bigger caches, shorter previews, slower checkpoints) | Lowers constants but every cost still grows with history. |
| Truncate old history | Loses data the user may need. |
| Chunks of 200 entries instead of one row per entry (5.C.3 of 2026-11-16) | A change to the last entry rewrites up to 200 entries, some of them large tool outputs; per-entry rows match the per-entry patches. |
| One append-only file per session | Fast appends and tail reads, but needs its own backup, deletion and crash rules and loses one transaction with the session status. |
| Outline first instead of the tail window | Best experience for long scroll-backs, but a bigger browser change; kept as step 3. |

## 7. Risks and what stays unsolved

- Scrolling far back shows a short loading moment per page (step 3 would reduce it).
- The browser's find-in-page already misses rows outside the virtual list; it will also miss
  unloaded pages.
- Todos, token usage and delivery ordering must come from the summary; tests must cover a todo
  list that was written before the window.
- A turn longer than the cap starts the window inside the turn; its duration and folding must still
  read correctly.
- Step 2 changes how logs are stored. A mistake could lose history, hence the backup, the
  per-conversation check and fallback to the old column, and the release-long way back (5.2.1).
  Today's stored data passed the split-and-rebuild check without exception.
- Translation recovery and ACP history merge must keep their current guarantees with range reads.
- The live store still holds a long history in memory during a turn until a lazy store exists.
- `session:patch` still goes to every connected browser (unchanged; see 10.2 of the 2026-11-16 document).

## 8. How to verify

- Before and after, on copies of the five largest sessions: first log row, bytes transferred and
  browser main-thread time, with the November A/B harness (450 ms latency, 375 KB/s) over HTTP/2.
- Unit tests: windowed patch application (inside, below, append, whole replace, epoch change),
  turn alignment, cap inside a long turn, summary values, `sinceSeq`.
- Step 2: checkpoint time and bytes written per checkpoint for a running 18 MB session; the
  split-and-rebuild check of 5.2.1 (passed for all 1,633 logs on 2026-12-18) repeated on a copy of
  the database right before the release, then per conversation during the conversion.
- After deployment: log-read `responseTime` from the journal and the share of minutes with event-loop
  stalls over 1 s, compared with section 3.

## 9. Decisions

On 2026-12-18 the owner agreed with the plan as proposed:

- Step 1 is the tail window; scrolling far back loads older pages. The outline (5.3) stays an
  optional later step.
- Step 2 converts a conversation only when it continues; an upgrade converts nothing (5.2.1,
  5.2.2), with a one-time database copy at the first start when free disk allows.

Release order, as explained to the owner: two separate updates. Update 1 ships step 1 alone; it
changes only how logs are loaded and leaves stored data untouched. Update 2 ships step 2 after
update 1 has run without problems for some days, so a problem in either can be traced to it.
Implementation has not started; it waits for the owner's go-ahead.
