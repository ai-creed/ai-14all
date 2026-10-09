# Code-Nav Index Contract v3.2 — Upstream Request to ai-cortex

Status: Proposal (consumer-authored, for the ai-cortex repo)
Date: 2026-10-09
Author: ai-14all (consumer)
Target: `docs/architecture/cortex-index-contract.md` v3.1 → v3.2, `src/lib/adapters/*`, `src/lib/call-graph.ts`, `src/lib/cache-store-sqlite.ts`, CLI `rehydrate`
Companion (consumer side): `2026-10-09-code-nav-hardening-and-v3.2-consumer-design.md` in ai-14all

## 1. Why

ai-14all's in-app code navigation (cmd+click, Go to Definition, symbol search,
Find References) is built entirely on the cortex per-worktree SQLite store. It
owns no index of its own by decision. The store today (v3.1) is a **call graph**
(`functions` + `calls`), not a **navigation index**, and that gap is the root of
most "code jump does nothing" reports.

Measured on the ai-14all worktree (1347 files, cortex 0.17.0, schema 3.1):

| Measure | Count |
|---|---|
| `functions` rows (functions, methods, classes) | 2539 |
| of which methods (`Class.method`) | 435 |
| `calls` rows, all with site coordinates | 13637 |
| `calls` resolved to a `file::name` target | 2186 (16%) |
| `calls` of kind `method` | 7401 (almost all unresolved `::member`) |
| interfaces, type aliases, enums, consts, namespaces indexed | 0 |

Consequences for a reader:

1. **Only callables exist.** Cmd+click on an interface, type alias, enum, enum
   member, exported const, or namespace has nothing to resolve against. In a
   TypeScript codebase that is the majority of jumps.
2. **No identifier range.** `functions` carries the *declaration* range only.
   A jump lands on the start of `export async function` rather than on the name,
   and the reader cannot derive the bare name without re-parsing
   `qualified_name` (which also has no documented separator rule; TS uses `.`).
3. **No references.** `calls` covers call/new/method-call sites only. Type
   positions, heritage clauses, import/export specifiers, JSX tags, decorators,
   and member accesses are not recorded, so "Find References" cannot be built.
4. **Method calls are unresolved.** `this.run()` and `svc.run()` become
   `::run`; the reader can only guess by bare name across the whole repo.
5. **Freshness is only signalled by `fingerprint` (HEAD sha).** A dirty-worktree
   reindex rewrites the store under the *same* fingerprint. A consumer keying
   its cache on `fingerprint` never picks up uncommitted edits, which is exactly
   the review-time scenario.

This document proposes an **additive minor bump to 3.2** that turns the store
into a usable navigation index while leaving every 3.1 table and column intact.

## 2. Scope and non-goals

In scope:

- a `symbols` table: every jumpable declaration, with kind, bare name, container,
  and both a declaration range and a name (identifier) range
- a `references` table: identifier occurrences in resolvable syntactic positions,
  with a resolved target key when the resolver can determine it
- `meta` additions for cheap change detection
- resolver improvements for `this.`/`self.`/`Class.` member calls
- CLI hygiene for `rehydrate`

Out of scope (explicitly):

- type inference or a full language server; resolution stays syntactic +
  import-binding based, like today
- a rename-stable symbol id (`functions.id` stays reserved)
- removing or reshaping `functions` / `calls` (that is a major bump)
- cross-worktree or cross-repo resolution

## 3. Versioning

- `meta.schemaVersion` becomes `"3.2"`. Per §1 of the contract this is a minor
  bump: additive tables and meta keys only.
- `PRAGMA user_version` (store format) is unchanged unless the writer's own
  store-format rules require it; the consumer gates on `schemaVersion` only.
- Readers written against 3.1 keep working unchanged. Readers written against
  3.2 MUST feature-detect (`meta.navCapabilities`, §7) and MUST fall back to
  `functions`-only navigation when a 3.1 store is encountered.

## 4. `symbols` table

One row per jumpable declaration. `functions` stays as the call-graph node set;
`symbols` is the navigation set and is a superset of `functions` for the kinds
that overlap.

```sql
CREATE TABLE IF NOT EXISTS symbols (
  key              TEXT    NOT NULL,  -- `${file}::${qualified_name}` (same convention as calls.from_key)
  file             TEXT    NOT NULL,  -- repo-relative POSIX path
  qualified_name   TEXT    NOT NULL,  -- container path joined with '.', e.g. `Class.method`, `Ns.Inner.fn`
  name             TEXT    NOT NULL,  -- identifier text of the name node (the bare name)
  kind             TEXT    NOT NULL,  -- §4.1 closed set
  container_key    TEXT,              -- key of the enclosing symbol row, NULL at module scope
  exported         INTEGER NOT NULL,  -- 0 | 1
  is_default_export INTEGER NOT NULL, -- 0 | 1
  is_declaration_only INTEGER NOT NULL, -- 0 | 1 (overload signature, `declare`, abstract, interface member)
  line             INTEGER NOT NULL,  -- declaration range (1-indexed, inclusive both ends, §3 of contract)
  col              INTEGER NOT NULL,
  end_line         INTEGER NOT NULL,
  end_col          INTEGER NOT NULL,
  name_line        INTEGER NOT NULL,  -- identifier range: the jump target
  name_col         INTEGER NOT NULL,
  name_end_line    INTEGER NOT NULL,
  name_end_col     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_symbols_key  ON symbols(key);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file);
```

Rules:

- `key` is **not unique**: TypeScript overloads, `declare` + implementation
  pairs, and re-declared namespaces produce several rows with one key. Readers
  MUST tolerate this and SHOULD prefer rows with `is_declaration_only = 0`.
- `qualified_name` separator is `.` in every language. Writers MUST NOT emit
  `::` inside `qualified_name` (it is reserved for the `key` separator).
- `name` is exactly the name node text. For computed or string-literal member
  names (`["foo"]`, `'foo'`) `name` is the unquoted literal. Anonymous
  declarations are not emitted, except `export default <anonymous fn/class>`
  which keeps today's convention: `qualified_name = "default"`, `name = "default"`,
  name range = range of the `default` keyword.
- Scope: module scope, plus members directly inside `class` / `interface` /
  `enum` / `namespace` / `object type` bodies. Function-local declarations and
  parameters are NOT emitted (they are noise for workspace symbol search and
  are reachable through editor-local features).
- For `kind = 'function'` and `'method'` and `'class'`, the row's `file`,
  `qualified_name`, `line`, `col`, `end_line`, `end_col`, `exported`,
  `is_default_export`, `is_declaration_only` MUST equal the matching
  `functions` row so a reader can join the two sets by `key`.

### 4.1 `kind` closed set

Readers MUST treat an unknown value as `other`.

| kind | Meaning | TS/JS nodes | Python | C/C++ |
|---|---|---|---|---|
| `function` | free function, incl. const-assigned arrow/function expression | `function_declaration`, `lexical_declaration` whose value is `arrow_function`/`function_expression`, `export default` fn | `function_definition` at module scope | `function_definition`, prototypes (`is_declaration_only=1`) |
| `method` | member callable, incl. constructor, getters, setters, static | `method_definition`, `method_signature` (decl-only) | `function_definition` inside `class_definition` | member functions inside `class_specifier`/`struct_specifier` |
| `class` | class | `class_declaration`, `abstract_class_declaration`, class expression assigned to a const | `class_definition` | `class_specifier` |
| `interface` | interface | `interface_declaration` | — | — |
| `type` | type alias / typedef | `type_alias_declaration` | `TypeAlias` assignment (optional) | `type_definition`, `struct_specifier`/`union_specifier` (see `struct`) |
| `struct` | struct / union | — | — | `struct_specifier`, `union_specifier` |
| `enum` | enum | `enum_declaration` | `class X(Enum)` (optional) | `enum_specifier` |
| `enum_member` | enum member | `enum_assignment` / enum body identifiers | class attrs of an Enum (optional) | `enumerator` |
| `variable` | module/namespace-scope binding that is not a callable | `lexical_declaration` / `variable_declaration` declarators whose value is not a function; destructured names each emit one row | module-level `assignment` targets | file-scope declarations |
| `property` | class field / interface member that is not callable | `public_field_definition`, `property_signature` | class-body assignments (optional) | field declarations |
| `namespace` | namespace / module block | `internal_module` (`namespace X {}`), `module` | — | `namespace_definition` |
| `macro` | preprocessor define | — | — | `preproc_def`, `preproc_function_def` |

Required in 3.2 for TypeScript/JavaScript: `function`, `method`, `class`,
`interface`, `type`, `enum`, `enum_member`, `variable`, `property`, `namespace`.
Python: `function`, `method`, `class`, `variable`. C-family: `function`,
`method`, `class`, `struct`, `enum`, `enum_member`, `type`, `variable`, `macro`.
Entries marked optional MAY be omitted; omission is not a contract violation.

## 5. `references` table

Identifier occurrences that *name* a symbol, in positions the resolver can
reason about. This is the source for Find References and for precise Go to
Definition from any identifier (not only callees).

```sql
CREATE TABLE IF NOT EXISTS "references" (
  file      TEXT    NOT NULL,  -- file containing the occurrence
  name      TEXT    NOT NULL,  -- identifier text at the site (member name only for member access)
  kind      TEXT    NOT NULL,  -- §5.1
  line      INTEGER NOT NULL,  -- identifier token range (1-indexed, inclusive)
  col       INTEGER NOT NULL,
  end_line  INTEGER NOT NULL,
  end_col   INTEGER NOT NULL,
  to_key    TEXT,              -- resolved symbols.key, NULL when unresolved
  from_key  TEXT               -- enclosing symbols.key (function/method/class body), NULL at module scope
);
CREATE INDEX IF NOT EXISTS idx_refs_to   ON "references"(to_key);
CREATE INDEX IF NOT EXISTS idx_refs_name ON "references"(name);
CREATE INDEX IF NOT EXISTS idx_refs_file ON "references"(file, line);
```

Note the quoting: `references` is not a SQLite keyword but quoting keeps the
DDL portable. Writers and readers MUST quote it consistently or pick `refs`;
the consumer accepts either name as long as `meta.navCapabilities` says which.

Rules:

- Unresolved references carry `to_key = NULL` and the identifier in `name`.
  This deliberately differs from `calls.to_key = '::name'`; the reader uses
  `name` for bare-name fallback.
- The range is the **identifier token** (for `a.b.c` the `c` token), never the
  whole expression. The whole-expression range remains available on `calls`.
- A declaration's own name is NOT a reference (it is in `symbols`).
- The row set MUST be deterministic for a given file content so incremental
  re-index (delete by `file`, re-insert) is exact.

### 5.1 Reference `kind` closed set

| kind | Position | TS/JS examples |
|---|---|---|
| `call` | callee of a call expression | `foo()`, `a.b()` → name `b` |
| `new` | constructor of a new expression | `new Foo()` |
| `type` | identifier in a type position | annotations, generics, `satisfies`, `as`, `typeof X`, `keyof X` |
| `extends` | heritage clause | `class A extends B`, `interface A extends B` |
| `implements` | heritage clause | `class A implements I` |
| `import` | import specifier (imported name, not the local alias) | `import { foo as bar }` → name `foo` |
| `export` | re-export / export specifier | `export { foo } from './x'` |
| `member` | property access that is not a call | `cfg.timeout`, `Enum.Member` → name of the member |
| `jsx` | JSX/TSX element tag | `<Button />` |
| `decorator` | decorator expression | `@Injectable()` |
| `read` | plain identifier read in an expression | `return handler` |
| `write` | assignment target | `handler = x` |

Required in 3.2: `call`, `new`, `type`, `extends`, `implements`, `import`,
`export`, `member`, `jsx`. `decorator`, `read`, `write` are OPTIONAL. If a
writer emits `read`/`write`, it MAY restrict them to identifiers whose `name`
matches some `symbols.name` in the same snapshot (name-set filter) to bound
row count; it MUST say so via `meta.navCapabilities.referenceKinds`.

Size budget (ai-14all, estimated from today's counts): calls 13.6k, types ≈
20k, imports/exports ≈ 7k, members/jsx ≈ 15k → about 55k rows, well under
10 MB. Writers SHOULD keep the required set under roughly 50 rows per file
average on typical TS repos.

## 6. Resolution rules (`references.to_key`, and `calls.to_key` improvements)

Resolution is syntactic, in this order; the first hit wins:

1. **Same-file qualified match.** `Class.member` written literally, or
   `this.member` / `self.member` / `cls.member` inside a class body →
   `${file}::${Class}.${member}`. (New: today `this.x()` becomes `::x`.)
2. **Same-file bare match.** `name` equals a module-scope `symbols.qualified_name`
   in the same file.
3. **Import binding.** `name` (or the receiver of `receiver.member`) is a local
   import binding → resolve specifier to a target file (existing logic) →
   named import: symbol with `qualified_name = importedName` in that file;
   default import: `is_default_export = 1`; namespace import: `member` in that
   file. Re-exports (`export { x } from`) MUST be followed at least one hop.
4. **Static member on an imported or same-file class.** `Foo.bar` where `Foo`
   resolves to a `class`/`enum`/`namespace` symbol → `${thatFile}::Foo.bar`.
5. Otherwise `NULL` (references) / `::member` (calls, unchanged for 3.1 compat).

Ambiguity rule: if a step yields more than one candidate row (overloads aside,
which share a key), the resolver MUST leave the reference unresolved rather than
guess, matching today's `pickUnique`.

`calls` SHOULD adopt steps 1 and 4 in 3.2 as well. That alone is expected to
move the 16% resolution rate on ai-14all into the 40–60% range, since 7401 of
13637 edges are member calls and a large share are `this.` calls.

## 7. `meta` additions

| key | Type | Meaning |
|---|---|---|
| `schemaVersion` | `"3.2"` | content contract |
| `navCapabilities` | JSON | `{"symbols":true,"references":true,"referencesTable":"references","symbolKinds":[...],"referenceKinds":[...]}` — the feature-detection surface; a 3.2 writer MUST emit it |
| `indexSeq` | integer as text | monotonically increasing per store, incremented on every successful write (full or incremental). Consumers compare it to detect any change, including dirty reindexes under the same `fingerprint` |
| `contentFingerprint` | text | stable hash over sorted `(path, content_hash)` of `files`. Lets a consumer skip re-ingest when content is unchanged even if `indexedAt`/`indexSeq` moved |

`fingerprint` (HEAD sha), `indexedAt`, `dirtyAtIndex` are unchanged.

## 8. Writer obligations

- All of `symbols`, `references`, `functions`, `calls`, `imports`, `files`,
  `meta` are written in **one transaction** per index/reindex. A reader opening
  the store read-only never sees `symbols` from one snapshot and `calls` from
  another.
- Incremental indexing deletes and re-inserts `symbols` and `references` rows by
  `file` for changed files, in the same transaction as `functions`/`calls`.
  Cross-file resolution (`to_key`) of **unchanged** files whose targets moved
  MUST be recomputed or the whole `references.to_key` column MUST be
  re-resolved; stale `to_key` values pointing at a deleted symbol are a
  contract violation.
- `meta.indexSeq` increments after the transaction commits.
- Store stays WAL; `.db-wal`/`.db-shm` present as today.

## 9. Reader rules (what ai-14all commits to)

- Gate on `schemaVersion` major 3, minor ≥ 1 as today. Detect 3.2 features via
  `meta.navCapabilities`, not via the version number alone.
- With `symbols` present: Go to Definition queries `symbols` by `name` (and
  by `Class.name` when a receiver is known), ranks by import graph, and lands on
  the **name range**. Workspace symbol search indexes `symbols(name,
  qualified_name, file, kind)`.
- With `references` present: Find References = rows with `to_key = <key>`,
  plus rows with `to_key IS NULL AND name = <name>` shown as "possible"
  matches. Without it: fall back to `calls` sites.
- Mirror/ingest skip is keyed on `indexSeq` (or `contentFingerprint`), never
  on `fingerprint` alone.

## 10. CLI changes

1. **Bug:** `ai-cortex rehydrate --help` performs a rehydrate instead of
   printing usage. Any unknown flag should print usage and exit non-zero.
2. **`rehydrate --json`** (and `index --json`): print one JSON object on
   stdout: `{ "dbPath", "cacheStatus": "fresh"|"stale"|"reindexed",
   "schemaVersion", "fingerprint", "indexSeq", "indexedAt", "dirtyAtIndex" }`.
   The consumer currently has to re-open the store to learn whether anything
   changed. Human output unchanged without the flag.
3. Exit codes: 0 on success (including `fresh`), non-zero with a one-line
   stderr reason on failure. Already the case in practice; make it explicit in
   `cortex-index-contract.md`.

## 11. Acceptance checks the consumer will run

Against the ai-14all repo after `ai-cortex index`:

- `SELECT count(*) FROM symbols WHERE kind='interface'` > 0, and a row exists
  for `WorktreeStatus` in `electron/code-nav/cortex-index-service.ts` with
  `name_line = line` and `name_col > col`.
- Row for `CortexIndexService.findDefinitions`: `kind='method'`,
  `name='findDefinitions'`, `container_key` = key of the `CortexIndexService`
  class row, `qualified_name='CortexIndexService.findDefinitions'`.
- Every `functions` row has a `symbols` row with the same `key` and identical
  declaration range.
- `SELECT count(*) FROM "references" WHERE kind='type'` > 0 and
  `WHERE to_key IS NOT NULL` ≥ 50% of `kind IN ('call','new','type','import')`.
- `this.open(keys)` inside `CortexIndexService.findDefinitions` resolves to
  `electron/code-nav/cortex-index-service.ts::CortexIndexService.open` in both
  `references` and `calls`.
- `meta.navCapabilities` parses and lists the emitted kinds; `indexSeq`
  increments across two consecutive `index --refresh` runs; a dirty-worktree
  reindex changes `indexSeq` and `contentFingerprint` while `fingerprint` stays.
- A 3.1 fixture store still ingests with the consumer's fallback path.

## 12. Rollout

1. Land `symbols` + `meta` additions first (TS adapter, then Python, C-family).
   Bump to 3.2 only once `navCapabilities` is emitted.
2. Land `references` with the required kinds; extend `navCapabilities`.
3. Resolver steps 1 and 4 for `calls` and `references`.
4. CLI hygiene (`--help`, `--json`).
5. Update `cortex-index-contract.md`: new §4 identity text covering `symbols.key`,
   new §7 storage shape, a `kind` appendix, and the `.` separator rule.

Each step is independently shippable; the consumer feature-detects per step.
