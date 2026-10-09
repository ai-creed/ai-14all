# Code-Nav Hardening and Contract v3.2 Consumer — Design

Status: Phase 1 implemented on branch `code-nav-hardening` (2026-10-09, plan `docs/superpowers/plans/2026-10-09-code-nav-hardening.md`); Phase 2 waits on ai-cortex contract v3.2
Date: 2026-10-09
Scope: `electron/code-nav/**`, `src/features/code-nav/**`, `shared/contracts/commands.ts` (code-nav section), `tests/unit/code-nav/**`, `tests/e2e/code-nav.test.ts`
Companion (upstream side): `2026-10-09-code-nav-index-contract-v3.2-upstream-request.md`
Supersedes nothing; extends `2026-05-29-code-nav-mvp-design.md`, `2026-06-04-code-nav-cortex-sqlite-source-design.md`, `2026-06-05-code-nav-peek-model-resolution-design.md`
Related memories: `mem-2026-05-29-i-have-good-thing-for-you-not-in-this-eb53a0` (consume cortex, own no index), `mem-2026-05-29-actually-i-prefer-2-my-work-project-is-1c4a2a` (SQLite mirror), `mem-2026-06-04-ai-cortex-v0-13-index-contract-v3-1-per-3d9c48` (v3.1 schema)

## 1. Current state (as of master `52056834`, app 1.9.1, ai-cortex 0.17.0)

```
ai-cortex CLI ──writes──▶ ~/.cache/ai-cortex/v1/<repoKey>/<wtKey>.db   (schema 3.1, read-only to us)
                               │ bootstrapWorktreeMirror (on watch start)   ─┐
                               │ CortexRefreshController (watcher batch →    │ ingestCortexStore
                               │   spawn "ai-cortex rehydrate" → ingest)    ─┘
                               ▼
                 ~/.cache/ai-14all/code-nav/<repoKey>/<wtKey>.sqlite        (mirror schema 2 + FTS5)
                               │ CortexIndexService (findDefinitions / findCallers / searchSymbols / …)
                               ▼ typed IPC (ids only; paths resolved in main)
      Monaco DefinitionProvider · LinkProvider · Files-pane Symbols mode · NavRouter/ModelProvisioner
      (ReferenceProvider exists but is NOT registered)
```

Measured on this worktree:

| Measure | Value |
|---|---|
| cortex `functions` / `calls` / `imports` | 2539 / 13637 / 2406 |
| mirror `functions` with `bare_name != qualified_name` | 0 (of 2539; 435 are methods) |
| mirror `calls` with `to_id` resolved | 2182 of 13625 (16%) |
| cortex store fingerprint vs HEAD before this session | `cf621ecd` (Aug 10) vs `52056834`; stale ≈ 2 months |
| mirror vs cortex store now | mirror `cf621ecd`, cortex `52056834` (mirror lags) |
| unit tests | 10 files under `tests/unit/code-nav/`; e2e 7 tests in `code-nav.test.ts` |

## 2. Findings

| # | Finding | Where | Effect |
|---|---|---|---|
| F1 | `bareName()` splits on `::`, but cortex qualified names use `.`. Every row's `bare_name` equals its `qualified_name`. | `electron/code-nav/ingest/cortex-store-to-mirror.ts` `bareName`; fixture `tests/unit/code-nav/helpers/make-cortex-fixture-db.ts` uses `Cli::parse`, a shape cortex never emits | Cmd+click on any method name (`.run(`) finds nothing. `findCallers` bare-name fallback never matches methods. |
| F2 | Ingest skip keyed on `source_fingerprint === meta.fingerprint` only. Cortex rewrites a dirty worktree under the same HEAD sha. | `ingestCortexStore` skip block | Mirror never reflects uncommitted edits until a commit lands. |
| F3 | Bootstrap ingests whatever cortex last wrote and never triggers a rehydrate; nothing watches the cortex `.db` itself. | `refresh/bootstrap-worktree-mirror.ts`, `electron/main/ipc.ts` watch wiring | Review opens on a stale index; external reindexes (agents calling `rehydrate_project` via MCP all day) never reach the app. |
| F4 | Refresh spawns bare `ai-cortex` from `PATH`; the plugin probe uses `resolveBinary` with login-shell + Homebrew fallbacks. | `refresh/cortex-refresh.ts` | Finder-launched builds with a minimal PATH would hit ENOENT and silently mark the worktree `no-cortex`. No marker has ever been written on this machine, so it has not bitten here yet, but the two code paths disagree. |
| F5 | Find References is not registered; the provider that exists returns the *caller function's* start line, not the call site, although the mirror already stores `site_*` columns. | `src/features/code-nav/monaco/register.ts`, `reference-provider.ts` | No references UX at all. |
| F6 | Only functions/methods/classes are indexed upstream. | cortex TS adapter | Types, interfaces, enums, consts, namespaces: no jump. Monaco's built-in TS definitions are disabled, so there is no fallback. (Upstream request covers this.) |
| F7 | Call resolution is 16%; `this.x()` → `::x`. | cortex `call-graph.ts` | Callers lists would be mostly empty even when enabled. (Upstream.) |
| F8 | No logging anywhere in `electron/code-nav`; both Monaco providers swallow IPC errors and return empty. | providers, `CortexIndexService` | Failures look like "nothing happened"; impossible to diagnose from the app. |
| F9 | Palette infers kind from `qualified_name.includes(".")` only. | `palette/SymbolResults.tsx` | Only ƒ / ◇ glyphs possible. (Resolved by v3.2 `kind`.) |

## 3. Plan

Two phases. Phase 1 needs nothing from upstream and fixes F1–F5, F8. Phase 2
consumes contract v3.2 (F6, F7, F9) behind feature detection so 3.1 stores keep
working.

Every task below is sized at ≤ 3 source files plus its tests, is test-first, and
is independently mergeable. Order within a phase is the recommended order.

### Phase 1 — hardening (no upstream dependency)

**T1. Correct bare names and receiver-aware definition lookup** (F1)

- Files: `ingest/cortex-store-to-mirror.ts`, `cortex-index-service.ts`, fixture helper.
- Tests first: rewrite `make-cortex-fixture-db.ts` to real 3.1 shapes
  (`GitRunner.run`, `::run`, `this.run` unresolved); add cases to
  `cortex-store-to-mirror.test.ts` asserting `bare_name = 'run'` for
  `GitRunner.run` and `'parseConfig'` for a free function; add to
  `cortex-index-service.test.ts`: `findDefinitions({name:'run'})` returns the
  method; `findDefinitions({name:'run', receiver:'GitRunner'})` ranks
  `GitRunner.run` first; `findCallers` bare fallback matches `::run`.
- Change: `bareName()` = text after the last `.` (and after `::` if present,
  defensively). Add optional `receiver` to `findDefinitions`; when present,
  exact-match `qualified_name = receiver + '.' + name` is tier 0, then fall
  through to today's ranking. `rankDefinitions` gains the tier.
- Renderer (own task T1b, 2 files): `definition-provider.ts` reads the text
  before the word; if it is `<Identifier>.` or `this.` pass `receiver`
  (`this` → omit receiver, add `preferSameFile: true`). Contract:
  `FindDefinitionsSchema` gains `receiver?: string`, `preferSameFile?: boolean`.

**T2. Freshness: skip on `indexedAt`, not only fingerprint** (F2)

- Files: `ingest/cortex-store-to-mirror.ts` (+ its test).
- Test first: fixture store with the same `fingerprint` but newer `indexedAt`
  and `dirtyAtIndex=1` → ingest MUST NOT skip; same `fingerprint` + same
  `indexedAt` → skip.
- Change: sidecar records `source_indexed_at`; skip only when fingerprint AND
  indexedAt AND `schema_version` all match. When v3.2 lands, prefer
  `meta.indexSeq` / `contentFingerprint` (see Phase 2).

**T3. Freshness: rehydrate on watch start and watch the cortex store** (F3)

- Files: `refresh/bootstrap-worktree-mirror.ts`, `watch/worktree-watcher.ts`
  (or a new `watch/cortex-store-watcher.ts`), `electron/main/ipc.ts` wiring.
- Tests first: `bootstrap` test asserts a `refresh` callback is invoked after a
  successful bootstrap ingest; new watcher test asserts a `change` event on the
  cortex `.db` path (or `.db-wal`) debounces into an ingest without spawning the
  CLI.
- Change: after bootstrap, call `refresh.refresh(keys, ids)` once (rehydrate is
  a sub-second no-op when fresh). Add a second chokidar watch on
  `<cortexCacheRoot>/<repoKey>/<wtKey>.db{,-wal}` scoped to the active worktree;
  on change → `ingestCortexStore` + `reconcileAvailability` (no spawn). This
  makes agent-driven MCP reindexes flow into the app for free and reduces how
  often the app itself has to spawn the CLI.

**T4. Resolve the cortex binary like the plugin layer does** (F4)

- Files: `refresh/cortex-refresh.ts`, `electron/main/ipc.ts` (inject
  `getCortexBinary`).
- Test first: `cortex-refresh.test.ts` gets a `spawn` seam asserting the
  resolved `command` + `prefixArgs` are used; a `null` binary → `no-store`
  reconcile without spawning.
- Change: `CortexRefreshDeps.resolveBinary: () => Promise<ResolvedBinary|null>`
  wired to the same `getCortexBinary` closure `electron/main/index.ts` already
  builds for `probeCortex`. Non-ENOENT failures keep the toast.

**T5. Find References on call sites** (F5)

- Files: `cortex-index-service.ts` (`findReferences`), `ipc/register.ts` +
  `shared/contracts/commands.ts` (`code-nav:findReferences`), then renderer
  `monaco/reference-provider.ts` + `monaco/register.ts` (second task, T5b).
- Tests first: service test — `findReferences({fnId})` returns call-site rows
  `{file, line, col, end_line, end_col, resolved: boolean}` from `calls` joined
  on `from_id → functions.file`, direct (`to_id`) first, bare-name matches
  flagged `resolved:false`; sites with NULL `site_line` fall back to the caller's
  declaration line. Renderer unit test for the provider: builds `file://`
  locations through `ModelProvisioner.ensureModel` exactly like
  `buildDefinitionLocations` (extract a shared `build-locations.ts` helper per
  the extract-repeated-code preference).
- Change: register `referenceProvider` for `LANGS`. Because locations are now
  real `file://` models, the "Model not found" peek crash that caused the
  deferral (`mem-2026-06-05`) no longer applies; remove the matching entry in
  `src/app/logic/known-renderer-errors.ts` only after the e2e below passes.
- Payload: `ReferenceRowPayload = { file, line, col, end_line, end_col, resolved, kind }`.

**T6. Diagnostics** (F8)

- Files: new `electron/code-nav/log.ts` (prefix `[code-nav]`, enabled when
  `AI14ALL_DEBUG` is set, matching the diagnostics env already documented in
  AGENTS.md), used from `cortex-refresh.ts` and `ipc/register.ts`.
- Log: watch/unwatch, bootstrap result, refresh spawn command + exit, ingest
  skipped/rebuilt with counts, `CortexKeysNotFoundError` and
  `CortexIndexNotReadyError` per channel (throttled per worktree).
- Renderer: providers keep swallowing errors for Monaco's sake, but emit one
  `console.debug` with the error when `window.__AI14ALL_DEBUG` is set.

Phase 1 exit criteria: all `tests/unit/code-nav` green; e2e additions in §6
(E1–E4) green; manual check on this worktree: cmd+click `this.open(` in
`cortex-index-service.ts` lands on `open`, Find References on `findDefinitions`
lists the IPC handler call site, and an uncommitted edit shows up in the palette
after the watcher batch without a commit.

### Phase 2 — contract v3.2 consumer

Gated on `meta.navCapabilities` in the cortex store (see upstream report §7).
A 3.1 store continues to produce today's functions-only mirror.

**T7. Mirror schema 3 + ingest of `symbols` / `references`**

- Files: `ingest/schema.sql`, `ingest/cortex-store.ts`, `ingest/cortex-store-to-mirror.ts`
  (reader changes in `source/cortex-store-reader.ts` as a separate task T7b).
- Mirror additions (consumer-owned, derived from upstream tables):

```sql
CREATE TABLE symbols (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL, file TEXT NOT NULL,
  qualified_name TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  container_id INTEGER,                      -- resolved from container_key at ingest
  exported INTEGER NOT NULL, is_default INTEGER NOT NULL, is_declaration_only INTEGER NOT NULL,
  line INTEGER NOT NULL, col INTEGER NOT NULL, end_line INTEGER NOT NULL, end_col INTEGER NOT NULL,
  name_line INTEGER NOT NULL, name_col INTEGER NOT NULL, name_end_line INTEGER NOT NULL, name_end_col INTEGER NOT NULL
);
CREATE INDEX idx_symbols_name ON symbols(name);
CREATE INDEX idx_symbols_key  ON symbols(key);
CREATE INDEX idx_symbols_file ON symbols(file);

CREATE TABLE refs (
  id INTEGER PRIMARY KEY,
  file TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
  line INTEGER NOT NULL, col INTEGER NOT NULL, end_line INTEGER NOT NULL, end_col INTEGER NOT NULL,
  to_id INTEGER,                             -- symbols.id or NULL (unresolved)
  from_id INTEGER                            -- enclosing symbols.id or NULL
);
CREATE INDEX idx_refs_to   ON refs(to_id);
CREATE INDEX idx_refs_name ON refs(name);
CREATE INDEX idx_refs_file ON refs(file, line);

CREATE VIRTUAL TABLE symbols_fts USING fts5(name, qualified_name, file, kind,
  content='symbols', content_rowid='id', tokenize='trigram');
-- functions / calls / functions_fts stay for the 3.1 fallback path.
```

- Ingest: when `navCapabilities.symbols`, populate `symbols` (+FTS) and, when
  `.references`, `refs`, resolving `to_key`/`from_key`/`container_key` to ids via
  one `Map<key, id[]>` (first non-declaration-only row wins). Skip logic moves
  to `indexSeq` when present (`contentFingerprint` as a secondary short-circuit),
  else T2's rule. `meta.nav_level` = `'functions' | 'symbols' | 'symbols+refs'`.
- Tests first: fixture helper gains a `v32: true` mode writing `symbols`,
  `references`, `navCapabilities`; assertions on ids resolved, FTS populated,
  `nav_level`; a 3.1 fixture still yields `nav_level='functions'`.

**T8. Query layer on `symbols`**

- File: `cortex-index-service.ts` (+ test).
- `findDefinitions` → when `nav_level != 'functions'`, query `symbols` by
  `name` (and `qualified_name = receiver.name`), rank with existing tiers plus
  a kind-aware tier for the hint the renderer passes (`kindHint: 'type' |
  'value' | 'any'`, derived from Monaco token type: a type position prefers
  `interface|type|class|enum`). Return rows with name range.
- `searchSymbols` → `symbols_fts`, returning `kind`.
- `findReferences` → `refs` by `to_id`, plus `name` matches flagged
  `resolved:false`; fallback to T5's `calls` path when `nav_level` lacks refs.
- `getWorktreeStatus` gains `navLevel`.

**T9. IPC contract**

- File: `shared/contracts/commands.ts` (+ `electron/preload`, `ipc/register.ts`).
- `DefinitionRowPayload` → `SymbolRowPayload`: adds `kind`, `name`, `name_line`,
  `name_col`, `name_end_line`, `name_end_col`, `container_qualified_name?`.
  Existing fields keep their names so Phase 1 renderer code compiles; the
  3.1 path fills `kind` with `'function' | 'method' | 'class'` by heuristic and
  name range = declaration start.
- `FindDefinitionsSchema` adds `kindHint`. New `FindReferencesSchema { symbolId }`.
- `WorktreeStatusPayload` adds `navLevel`.

**T10. Renderer: land on the name, show kinds, references from `refs`**

- Files: `monaco/build-definition-locations.ts` (use name range when present),
  `monaco/definition-provider.ts` (pass `kindHint` from
  `model.getLineTokens`/word context), `palette/SymbolResults.tsx` (+ CSS in
  the owning module under `src/styles/modules/`, glyph per `kind` honoring the
  TUI design language and all four themes — run the `ai-14all-ux-design`
  mockup gate before touching the palette visuals).
- Unavailable copy: `unavailable-message.ts` adds a line for
  `navLevel === 'functions'`: "Update ai-cortex for type and reference
  navigation."

### Explicitly not in this design

- Replacing the mirror with direct reads of cortex's store (decided against in
  the 2026-06-04 spec; T3 makes the mirror track the store closely enough).
- Owning any parsing in ai-14all (memory `mem-2026-05-29-i-have-good-thing…`).
- Rename, implementations, type-definition providers; editable code.

## 4. Contract the consumer relies on (consumer view)

This is the subset of the upstream v3.2 proposal that the code here reads. If
upstream lands something different, update this table and T7–T10 together.

| Need | Reads | Fallback when absent |
|---|---|---|
| Feature detection | `meta.navCapabilities` JSON: `symbols`, `references`, `referencesTable`, `referenceKinds` | treat as 3.1 (`nav_level='functions'`) |
| Change detection | `meta.indexSeq`, `meta.contentFingerprint` | `fingerprint` + `indexedAt` (T2) |
| Definitions | `symbols(key, file, qualified_name, name, kind, container_key, exported, is_default_export, is_declaration_only, line, col, end_line, end_col, name_line, name_col, name_end_line, name_end_col)` | `functions` with `bare_name` derived by last `.` |
| Symbol identity / joins | `key = file || '::' || qualified_name`; `qualified_name` uses `.` only; keys may repeat (overloads) | same for `functions` |
| References | `"references"(file, name, kind, line, col, end_line, end_col, to_key NULL-when-unresolved, from_key)`; required kinds `call,new,type,extends,implements,import,export,member,jsx` | `calls` sites (`site_*`), bare-name fallback by `to_key LIKE '::%'` |
| Coordinates | 1-indexed, inclusive both ends; Monaco `Range(startLine, startCol, endLine, endCol + 1)` for the exclusive end | same |
| Store access | read-only `better-sqlite3`, `busy_timeout`, only after CLI exit or on `.db` change debounce | same |

## 5. Edge cases

- Overloaded functions: several `symbols` rows per key; definition list shows
  all, implementation (`is_declaration_only=0`) first.
- Default export anonymous function: `name='default'`; cmd+click on an imported
  default binding resolves via `imports` tier + `is_default`.
- Receiver is `this` inside a nested arrow function: resolve by same-file class
  members first (`preferSameFile`), never cross-file.
- Word under cursor is a keyword or a string: `getWordAtPosition` returns null
  or a non-identifier; provider returns null (unchanged).
- Dirty worktree, HEAD unchanged: T2/T3 must re-ingest; `dirtyAtIndex` banner
  still shows in the palette.
- Cortex writing while we read (`.db-wal` growing): the store watcher debounces
  ≥ 500 ms and the reader uses `busy_timeout`; an ingest that hits
  `SQLITE_BUSY` is retried once on the next debounce, never surfaced as
  `no-cortex`.
- Worktree switch mid-refresh: `CortexRefreshController.running` keyed per
  worktree already serializes; the store watcher must be closed in
  `unwatchWorktree`.
- Mirror from schema 2 opened by schema-3 code: full rebuild path already drops
  all tables; add `symbols`/`refs`/`symbols_fts` to the drop list.
- Very large repos (≈ 8k files): `refs` ≈ 300k rows; ingest stays in one
  transaction with prepared statements (today's pattern); budget < 3 s.
- Packaged app with minimal PATH (T4): resolved binary null → `no-cortex`
  marker, status copy "Install ai-cortex ≥ 0.13…", no spawn attempted.

## 6. Test plan

Unit (vitest, `tests/unit/code-nav/`): every task above lists its tests first.
Fixture helper becomes the single source of realistic 3.1 and 3.2 stores.

E2E (`tests/e2e/code-nav.test.ts`, extend, do not replace):

- E1 Go to Definition on a **method** call (`runner.run(` → `GitRunner.run`).
- E2 Find References (Shift+F12) on a function shows call sites in the peek
  with real previews; selecting one navigates to the call line and column.
- E3 Edit a watched file in the fixture repo **without committing**; after the
  watcher batch, the Symbols palette shows the new function.
- E4 Externally rewrite the cortex store (simulate an MCP reindex) with the
  review pane open; the palette reflects it without an app-driven spawn.
- E5 (Phase 2) Cmd+click on an interface name lands on the identifier; palette
  shows an interface glyph.
- E6 (Phase 2) A 3.1 fixture store still passes E1–E3 (fallback path).

## 7. Open questions

1. T3 store watcher: watch `.db` mtime or `.db-wal`? WAL mode means the main
   file's mtime moves only on checkpoint. Plan: watch both and debounce.
2. Should the app stop spawning `rehydrate` entirely once the store watcher
   exists, relying on cortex's own MCP/CLI activity? Keep the spawn for now;
   revisit with usage data.
3. `kindHint` from Monaco tokens is best-effort; if token lookup is unreliable
   in the diff editor, fall back to `'any'`.
