# Memory insights — app memory over time, per-terminal attribution, leak findings, quiet badge

**Date:** 2026-12-02 · **Status:** design approved (2026-12-02), revised after spec review rounds 1–2 (mirror dedupe, expected renderer set, suspend/resume, thinning statistics, persisted trend windows), **implemented (2026-12-02)**
**Prototype (approved 2026-12-02):** `docs/design-specs/2026-12-02-memory-insights-prototype.html`
**Builds on:** insights capture module (`services/insights/`, `electron/main/services/insights-host.ts`),
insights dashboard slice 1 (`docs/design-specs/2026-07-28-insights-dashboard-design.md`),
terminal remount fidelity (`docs/superpowers/specs/2026-12-01-terminal-remount-fidelity-design.md`)
**Related memory:** `mem-2026-12-01-terminal-remount-keep-a-live-renderer-d1202b`

## 1. Intent

ai-14all uses about 1.5 GB of its own memory with 9 terminal sessions open (hand-measured 2026-12-02:
main 555 MB, renderer 486 MB, GPU 295 MB, helpers about 165 MB). The CLIs running inside its terminals are
separate processes and come on top of that. For an app that is mostly terminals, the user considers this
high. Since terminal remount fidelity merged, every session also keeps a live xterm in the renderer
alongside its main-process mirror, which roughly doubles the per-terminal cost on purpose.

The user wants to:

1. **See where the memory goes.** App memory over time, from launch to now, for every run. Split by
   process, and within that by **session and terminal**.
2. **Catch leaks.** Watch the JS heap and other leak signals, and log anything suspicious so an agent
   can investigate later.
3. **Be told quietly when something is off.** A small badge on the Insights button for the user. Full
   evidence goes to a log that agents read.
4. **Have Insights judge the numbers.** The app decides whether usage is abnormal or leaking. The user
   does not eyeball charts.

The data also informs a later, separate decision about rewriting the app in Rust.

## 2. Goals, non-goals, anti-goals

**Goals**
- Memory samples for every app run, from launch to now, kept with insights retention (365 days).
- Per-process memory that **matches Activity Monitor** for main and renderer.
- Per-session/per-terminal estimates for both the renderer xterm and the main-process mirror.
- An explicit "not attributed" remainder, so nothing is double-counted.
- Automatic findings (leak / abnormal), each with a severity and a log entry agents can read.
- A quiet badge on the existing Insights chip.
- A memory view in the Insights dashboard, as prototyped.

**Non-goals**
- Memory of CLI processes running inside terminals (claude, codex, node, shells). They are separate
  processes, not ai-14all's own memory.
- Heap snapshots / allocation profiling. That is a possible follow-up: an on-demand capture triggered
  after a finding.
- Automatic remediation, such as trimming scrollback or releasing terminals. No memory budget or caps.
- Windows/Linux-specific accuracy work. The app ships on macOS; other platforms degrade to the
  "approximate" path (§4.2).

**Anti-goals (failure even if it "works")**
- Numbers that disagree with Activity Monitor without saying so. Every value is labelled **measured**,
  **estimated** or **approximate**.
- A monitor that is itself a meaningful memory or CPU cost, or that makes the main process do more than
  cheap reads.
- Noisy alerts: a badge that lights for normal behaviour, toasts, sounds or counts.
- Terminal content, file paths or other content leaving the terminal into the store or the logs.

## 3. Approaches

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | Sample in main and renderer (cheap reads only). Store, thin, analyze and log in the **insights worker**. Badge via an event. | Most work, but one store, history across runs, existing retention, privacy rules and dashboard | **Chosen** |
| B | Same sampler, JSONL log only, dashboard reads the file | Faster, but no cross-run history ("abnormal" needs it), no retention/privacy rules, and a second data path | Rejected |
| C | Periodic Chromium/V8 heap snapshots | Precise about *what* leaks, but freezes the process for seconds and costs hundreds of MB | Rejected for continuous use; a candidate on-demand follow-up |

**Split decided by the user:** collection runs where the data lives (main, renderer). Everything else
(storage, thinning, rules, log writing, the badge decision) runs in the insights worker
(`utilityProcess`), keeping Electron main thin per AGENTS.md.

## 4. Measurement facts (verified 2026-12-02, Electron 41.1.1, macOS)

Measured with a probe app and compared against `footprint` (the Activity Monitor "Memory" number):

| Process | `app.getAppMetrics()` `workingSetSize` | `process.getProcessMemoryInfo().private` | `footprint` |
|---|---|---|---|
| main | 151 MB | 43 MB | 43 MB |
| renderer (blank) | 95 MB | — | 21 MB |
| renderer (JS data) | 261 MB | 152 MB | 150 MB |
| GPU | 65 MB | n/a (not callable) | 12 MB |
| network helper | 47 MB | n/a | 7 MB |

### 4.1 Rules derived from this
- `app.getAppMetrics()` enumerates processes: `pid`, `type`, `serviceName`, `name`, `creationTime`. Its
  working set includes shared pages and overstates memory 3–5× on macOS. **Never present it as the
  measured value.**
- `process.getProcessMemoryInfo().private` matches `footprint` within about 2%, but only for the
  **calling** process. Main and renderer each report their own: **measured**.
- **JS heap:** `process.memoryUsage()` in main (`heapUsed`, `heapTotal`, `external`, `arrayBuffers`).
  In the renderer, `process.getHeapStatistics()` (`usedHeapSize`, `totalHeapSize`, in KB) and
  `process.getBlinkMemoryInfo()`.
- **Electron baseline:** a bare Electron 41 app with one blank window uses about 83 MB total
  (main 43 + renderer 21 + GPU 12 + network 7). The memory chart draws this as a reference line.

### 4.2 GPU and helper processes
- **Every 5 minutes**, the worker runs macOS `/usr/bin/footprint <pid…>` for the non-main, non-renderer
  pids from the latest sample (one invocation for all of them). The results are **measured**.
- **Between runs**, the dashboard shows the last measured value. When none exists yet, it shows the
  working set labelled **approximate**.
- **If `footprint` is missing, fails, or takes > 2 s:** stay approximate and log it once per run.
  Retry on the next 5-minute tick.
- **Measured cost:** median about 52 ms over 10 runs on two Electron (Slack Helper) pids, range
  51–57 ms. That is about 3 % of the 2 s timeout above, once per 5 minutes on the worker thread (never
  on main), so GPU/helpers stay **measured** and the approximate-only fallback was not needed.
- **Parser:** it reads the per-process header lines, `<name> [pid]: … Footprint: N <unit>`.
- Windows/Linux footprint is unsupported; values there stay approximate.

## 5. What is sampled

A **sample** is taken every **30 s** while insights capture is enabled. It is assembled in main from two
parts:

**Main part** (main process, synchronous cheap reads):
- `ts`, `appRunId` (the existing per-launch id the host already stamps).
- Process list from `app.getAppMetrics()`: `pid`, `type`, `serviceName`, `creationTime`, working set.
- Main's own `getProcessMemoryInfo().private` plus `process.memoryUsage()`.
- **Per main-process terminal mirror:** `sessionId`, `rows held` (`buffer.normal.length`, plus alternate
  rows when active), `cols`, `altScreen`, `live: boolean`, `adopted: boolean`.
  - **One record per actual mirror.** The held set is the **union, keyed by terminal `sessionId`**, of
    `TerminalService`'s mirrors map and the XBP catalog's adopted mirrors. `takeMirror()` hands the
    catalog the *same* `PtyMirror` object while the service keeps it in its map, so a live adopted
    session appears in both sources but is **one** mirror: one record, `live: true, adopted: true`,
    estimated once.
  - After the PTY exits, the service drops its map entry and the catalog keeps the adopted mirror until
    its drain finishes: one record, `live: false, adopted: true`.
  - A plain shell mirror is `live: true, adopted: false` and is disposed on exit.
  - If the two sources ever hold *different* mirror objects for one `sessionId`, the sampler emits one
    record per object and logs a `monitor` line; this is itself the double-holding a leak check wants
    to see, and the `count-mismatch` rule catches it.
- **Expected main population:** the union, keyed by `sessionId`, of session ids live in `TerminalService`
  and session ids held by the catalog. Sent as a set of ids, not two counts, so the worker never adds
  the two populations.

**Renderer part** (pushed by the renderer on its own 30 s timer through a new preload method; main
holds the latest one):
- Renderer `getProcessMemoryInfo().private`, `getHeapStatistics()` and `getBlinkMemoryInfo()`.
- **Per renderer terminal-registry entry:** `sessionId`, `rows held`, `cols`, `altScreen`, `attached`,
  `released`. This needs a read-only `stats()` on `terminal-registry.ts`.
- **Session attribution:** for each registry entry, the owning `ProcessSession`'s `id`, `workspaceId`
  and `provider` (`AgentProvider | null`). Also whether the session still exists in workspace state
  (`removed: boolean`). The payload keeps a `worktreeId` field, but it is always stored null (see the
  deviation under **Privacy** below).
  - `label` and `command` are **not stored**: `label` can be user-entered text and `command` is a
    command line.
  - The dashboard resolves the display label from live workspace state when the process still exists.
    Otherwise it falls back to the provider name, or `shell` when there is no provider.
- **Expected renderer population**, computed from workspace state independently of the registry, so a
  missing registry entry is still visible to the worker:
  - `expectedTerminalSessionIds`: the `terminalSessionId` of every `ProcessSession` in renderer
    workspace state whose `terminalSessionId` is **non-null** and **not released** in the registry.
  - **Not eligible** (never expected to have an entry): sessions with `terminalSessionId: null`. This
    covers restored sessions in the lazy `restarting` state (`workspace-state.ts` restores them with
    `terminalSessionId: null`) and any other session that has no terminal yet.
  - The registry creates an entry on first write or attach. A just-spawned terminal that has not
    written yet is briefly expected without an entry; the 10-minute persistence of `count-mismatch`
    absorbs that.
  - Carries ids only, together with each id's `processSessionId` for attribution in the finding's
    evidence.

If the renderer part is older than 90 s, the sample marks it `rendererStale: true`. The dashboard shows
renderer values as stale, and the rules skip renderer-based checks for that sample.

**Estimate formula:** `rows × cols × 12 B`. This is xterm cell storage, matching the remount spec's
measured 23.5 MB per 10 000 × 200 terminal. Both renderer and main use the same formula. The
drawing layer and DOM are excluded and stated as such in the UI.

**Privacy:**
- Ids and `provider` only.
- No terminal text, titles, cwd or paths. `assertNoAbsolutePathsDeep` already enforces paths at insert.
- Workspace display names are resolved in the dashboard from the renderer's workspace index, exactly as
  the workspaces view does today.
- **Implementation deviation:** worktree ids are absolute worktree paths in this app, and some
  workspace ids are path-keyed. The store path guard rejected these and silently stopped capture (found
  by e2e). So renderer entries **never store `worktreeId`** (always null), and `workspaceId` is stored
  only when it contains no `/` or `\` (path-keyed workspaces store null).
- **Main-side id check:** main does not trust the renderer's sanitizing. The report schema
  (`shared/models/memory-report.ts`) turns any nullable id (`processSessionId`, `workspaceId`,
  `worktreeId`) that contains `/` or `\`, looks like an absolute path (`/`, `~`, `X:\`, `X:/`, `\\`),
  or exceeds 128 characters into null, and `provider` that fails the same check with a 64-character cap into null. An
  entry or expected item whose required id fails the same check is dropped. A hostile id therefore
  cannot make every insert of the sample throw and fill the outbox.

## 6. Storage

- **New observation kind `app.memory`**, one observation per sample, with the whole sample in
  `payload`. It is registered in `PAYLOAD_SCHEMAS` with a zod schema.
  - `source: "app"`, `origin: "app-managed"`, `tsPrecision: "exact"`, `appRunId` set.
  - Delivered through the existing host `produce()` → outbox → worker path, so it gets the existing
    consent gating, wipe handling and at-least-once delivery for free.
  - When capture is disabled, nothing is sampled. The dashboard shows "memory capture is off".
- **Thinning** runs in the worker, hourly:
  - samples older than 24 h are replaced by one **30-minute aggregate** per run;
  - each aggregate holds min, mean and max per process value;
  - **per terminal and per side** (renderer entry, main mirror), the aggregate holds **estimate
    statistics, not reconstructable inputs**. The estimate (`rows × cols × 12 B`) is computed per raw
    sample from that sample's contemporaneous rows and cols, then reduced:
    - `estFirst`, `estLast` (with their sample timestamps), `estMin`, `estMean`, `estMax`;
    - `rowsMax` and `colsLast` for display only, never used to recompute bytes;
    - `stateLast` (live / exited / orphan) and the attribution ids from the last sample;
    - `samples` (how many raw samples in the bucket held this terminal);
  - **per bucket totals**, reduced from per-sample sums: `terminalsEst` (sum over all terminals and both
    sides in each sample) and `notAttributed` (measured total minus that sum), each with first, last,
    min, mean and max. Summing per-terminal means is never used for the chart, because a terminal that
    is present for part of a bucket would skew it;
  - it is stored as kind `app.memory.agg` with a deterministic `eventId` (run + bucket start), so a
    rerun of thinning is idempotent.
  - Raw rows are deleted only after their aggregate commits.
  - Aggregates carry `sampleTs`. **Late-sample rule (lossless):** a raw sample whose timestamp is
    already represented in an aggregate is dropped. A late sample that is unique is merged into the
    existing aggregate in the same transaction as its raw delete. Thinning isolates failures per
    bucket: a bad bucket keeps its raw rows and the other buckets continue.
- **Historical queries over aggregates** use only those fields:
  - charts plot the bucket `mean`, with the `min`–`max` band available to the tooltip;
  - the terminals table for a past range shows each terminal's `estLast` of the last bucket in range,
    and `Δ this run` = that value minus the run's earliest `estFirst` for the terminal;
  - peak values (run picker "peak") use `estMax` / total `max`.
  - Over raw rows the same quantities come straight from samples, so raw and aggregated views agree on
    `first`, `last`, `min` and `max`.
- **Trend windows (`app.memory.window`).** The trend rules (§7) need ten-minute minima over six
  **awake** hours, which can span far more than the 24 h raw retention when the machine sleeps. So the
  worker persists each closed trend window as its own small row, and the fits read only these rows,
  never raw samples or 30-minute aggregates:
  - **Window boundaries** are on the awake-uptime axis (§11a.5). A window closes after **10 awake
    minutes**, or **early** at a suspend or any gap (> 90 s between samples). A closed-early window is
    kept, flagged `partial`. So the still-open window only ever holds contiguous samples from the last
    ≤ 10 wall-clock minutes, which raw retention always covers.
  - **Fields:** `appRunId`, `windowIndex`, `awakeStart` / `awakeEnd` (awake-uptime ms), `tsStart` /
    `tsEnd` (wall clock), `samples`, `partial`; per process `main` and `renderer` (main-window renderer
    only): `heapUsedMin`, plus the terminal estimate sum for that process side at the window's last
    sample (`terminalsEstLast`, for the `heap-trend` terminal-growth guard); and `notAttributedMin`
    (measured main + main-window renderer minus all terminal estimates, the `unattributed-growth`
    series). Renderer fields are null for a window whose renderer part was stale throughout.
  - **Implemented additions:** each window also carries `ruleTotalMean`, `sampledMs`, `sampleTs` and
    `lastSampleTs`.
  - Ids and numbers only. Deterministic `eventId` (run + `windowIndex`), so a re-close after a restart
    is idempotent.
  - **Never thinned.** Kept with the 365-day retention (at most 144 rows per awake day).
  - The fit for both rules uses the current run's windows whose `awakeEnd` lies within the last
    **6 awake hours**, plotted at each window's awake midpoint. Missing windows (non-suspend gaps)
    stay missing; the minimum window count before a fit is allowed is a `memory-rules.ts` threshold.
- **Suspension intervals:** `app.memory.suspend` / `app.memory.resume` observations (§11a.5) are
  never thinned either, so the awake-uptime mapping for any run can be rebuilt at any time.
- **Retention:** existing 365-day `pruneRetention`; no change.
- **Rough volume:** 2 880 raw rows per day of uptime (pruned after 24 h) plus 48 aggregates and at most
  144 trend windows per day.

## 7. Findings (the rules)

The worker evaluates the rules after each inserted sample. Each finding has:
- `findingId`, `rule`, `severity` (`critical` | `warning` | `notice`), `state` (`open` | `resolved`);
- `firstSeen`, `lastSeen`, and `evidence`: rule-specific numbers and the sample timestamps they came
  from.

| Rule | Condition | Severity |
|---|---|---|
| `orphan-terminal` | A renderer registry entry or main mirror exists for a session that is removed from workspace state (renderer) or no longer live in `TerminalService` and not adopted by the XBP catalog (main), on **3 consecutive samples** | critical |
| `count-mismatch` | The set of renderer registry entry ids ≠ `expectedTerminalSessionIds` (§5), or the set of main mirror `sessionId`s ≠ the expected main population (§5, the **union** of live and catalog-held ids, never their sum), for **10 consecutive minutes**, and not explained by an orphan finding. Compared as **sets**, so evidence names the missing and extra ids. A main side with two mirror records for one id is also a mismatch | warning |
| `heap-trend` (main and renderer separately) | Over the last **6 awake hours**, take the **minimum `heapUsed` per 10-min window** (from persisted trend windows, §6) (a post-GC proxy; GC cannot be forced in production). A least-squares slope **> 2 MB/h** with **r² ≥ 0.8**, while the terminal estimates for that process grew **< 25 %** of the heap growth | warning |
| `unattributed-growth` | Measured total minus all terminal estimates grows **> 50 MB/h** (same persisted windowed-minimum + fit method) over 6 awake hours | warning |
| `above-typical` | Total (measured + approximate) above the **p75 + 15 %** of the last 10 completed runs at the same uptime bucket (1 h buckets) for **30 min**. Requires **≥ 3** prior runs that reached that uptime | notice |
| `absolute-ceiling` | Total ≥ **3 GB** for 5 min | warning |

**Lifecycle:**
- A finding **resolves** when its condition has been false for 30 min, or when its run ends.
  Orphans resolve as soon as the entry is gone.
- A renderer-side condition (renderer `orphan-terminal`, renderer `count-mismatch`, renderer
  `heap-trend`) is **unknown**, not false, on a sample whose renderer checks are skipped (stale
  renderer part, §5, or no registry reported). Unknown pauses that key: its streak neither advances
  nor resets, a false timer neither starts nor advances, and an open finding stays open with
  `lastSeen` and `evidence` unchanged. Durations count only evaluated time (the interval ending at an
  unknown sample is not counted). Only a gap resets a paused streak. Main-side keys are unaffected.
  A pause has no time limit, and paused state survives a worker restart (§11a.6).
- On each transition (`open`, `resolved`) the worker appends one JSONL line (§8).
- `evidence` updates while the finding is open but is not re-logged; only `open` and `resolved` lines
  are written.
- The user can **acknowledge** a finding in the dashboard. That clears it from the badge but keeps it
  listed and logged, and writes an `acknowledged` line.

**Thresholds** live in one `memory-rules.ts` config object, so they can be tuned without touching the
rule logic. All thresholds above are starting values (builder may adjust after the first-week dogfood;
record any change here).

## 8. Log for agents — `logs/memory-warnings.jsonl`

- **Location:** `<userData>/logs/memory-warnings.jsonl`, next to the existing audit logs.
- **Writer:** the insights worker. Append-only and best-effort, like `PtyInputAuditLogger`. When the
  file is over 5 MB at worker start, it is **truncated to empty** (not trimmed to the newest lines). It
  never throws into the app.
- **One line per transition:**

```json
{"ts":1764604740000,"event":"open","findingId":"mw_1201T1540_heap-trend_9c1e","rule":"heap-trend",
 "severity":"warning","appRunId":"…","process":"renderer",
 "evidence":{"windowH":6,"slopeMBPerH":4.1,"r2":0.93,"heapMinFirstMB":201,"heapMinLastMB":268,
 "terminalEstGrowthMB":0.4,"sampleRange":[1764511200000,1764604740000]},
 "context":{"totalMB":1610,"rendererMB":486,"mainMB":555,"sessions":9,"rendererStale":false}}
```

- `findingId` is the **log ref** the dashboard shows and copies. An agent greps the file for it.
- **Logged:** ids and `provider` only, never labels or content (§5 privacy).
- **Also logged** as `event: "monitor"` lines: sampler and worker failures, and the first `footprint`
  failure per run. These tell an agent whether the monitor itself was healthy.
  - **Sampler:** main forwards each sampler error and each tick over 20 ms (`slow tick N ms`) to the
    worker (`reportMemoryMonitor`), which writes it with `source: "sampler"`.
  - **Worker:** any monitor failure (boot, apply, hourly, ack) is written with `source: "worker"` and
    the error message, at most once per run per distinct message, so a failure that repeats on every
    sample writes one line.

## 9. Badge and dashboard

**Badge** (prototype "main window chrome"):
- One 6 px status dot on the existing Insights chip (`MainColumnChrome.tsx`, `insights-entry-button`).
- **Gold** (`--warning`) when an open, unacknowledged **warning** exists. **Red** (`--danger`) when a
  **critical** one exists.
- **Notices never light the badge.**
- **Hidden while capture is off.**
- Hover/focus: a one-line summary. The chip's `aria-label` carries the same text, so the meaning is
  never color alone. Click opens Insights on the memory view.
- No toast, sound or count.
- **Data path:** the worker posts a `memoryStatus` message (highest open unacknowledged severity plus
  counts) on change → host → main → renderer event `insights:memoryStatus`.
- **Pull-on-mount**, like `InsightsNotice`'s `checkNoticePending`, so a status emitted while the
  renderer was not listening is not lost.
- **Routing:** the overlay covers the chip bar, so badge-to-memory routing applies to the closed
  overlay and the detached window. The e2e covers the detached window.
- **Styles:** the memory view styles live in their own module, `src/styles/modules/insights-memory.css`
  (split to respect the 800-line module cap). The badge dot stays in `insights.css`.
- **Terminals table:** a terminal absent from the newest sample or bucket in range shows `exited`.
  `orphan` comes only from open findings. A stale renderer part does not imply closed.

**Dashboard memory view:** implement the approved prototype. It is a third tab, `memory`, next to
`overview` and `workspaces`. Sections, top to bottom:
1. **Stat tiles:**
   - app memory now, with the typical range;
   - terminals (est.) with count and share;
   - growth this run (terminals vs not attributed);
   - findings by severity.
2. **App-memory-over-run chart:**
   - lines: total, terminals est., your-typical band (p25–p75 of the last 10 runs at the same uptime);
   - **Electron baseline reference line** (about 83 MB; new vs prototype);
   - finding markers;
   - crosshair tooltip;
   - range `1h | 24h | whole run`;
   - a run picker listing earlier runs (launched, length, peak, findings).
3. **Findings list:** severity glyph, word and color, description, time, log ref, `copy log ref`, and
   **`acknowledge`** (new vs prototype).
4. **Per-process small multiples:** main, renderer, GPU, helpers. Footprint plus JS heap where one
   exists. Each value is tagged measured or approximate.
5. **Terminals table:**
   - one row per held terminal: label · workspace / session, state (live / exited / orphan), rows,
     renderer est., main copy est., total, share bar, Δ this run;
   - a **"not attributed"** row and an **"all terminals"** total row.

**States** (as prototyped): loading, empty (`no memory samples yet`), capture off
(`memory capture is off`), error (`insights store unavailable`), stale renderer part (values dimmed with
a `stale` tag).

**New worker queries:**
- `memorySeries(runId, range)`: raw or aggregate, picked by age;
- `memoryRuns()`;
- `memoryFindings(runId)`;
- `memoryTypical(uptimeBuckets)`.

Each uses the existing read-result envelope (§4.1 of the dashboard spec).

Must pass the ai-14all-ux-design conformance checklist in dark, light, warm and tui.

## 10. Cost budget for the monitor itself

- **Main, per 30 s tick:** `getAppMetrics` + `getProcessMemoryInfo` + `memoryUsage` + one pass over the
  mirrors map. Target **< 5 ms**, measured in a unit/perf test; log a `monitor` line if a tick exceeds
  20 ms.
- **Renderer, per 30 s tick:** heap/blink reads + one pass over registry entries. No DOM reads.
- **Worker:** one insert per sample, the rule evaluation, and hourly thinning.
- **Worker reads:** the run list and the typical band never parse raw or aggregate payloads in JS for
  every run. Awake time comes from markers and sample timestamps (aggregate `sampleTs` via
  `json_each`), peak from aggregate maxima in SQL plus one pass over the (≤ 24 h) raw samples, and
  the typical band from three window fields read with `json_extract`. Per-run summaries are cached
  for the worker's lifetime and rebuilt when the run's row count or ts span changes. Measured in
  `tests/perf/memory-queries.perf.test.ts` (365 one-day runs plus an open run with 24 h of raw
  samples): about 12 ms median each, under a 500 ms budget (about 600 ms each before the change).
- **Typical band request:** the dashboard asks for at most the newest 48 awake hours (the IPC cap).
- The monitor's own processes appear in the samples like everything else, so its cost is visible.

## 11. Constraints

- **Architecture (AGENTS.md):**
  - renderer has no Node access; new preload methods are typed;
  - main stays thin;
  - logic lives in `services/insights/` (pure, unit-tested); the Electron shell lives in
    `electron/main/services/`.
- **Insights rules:** consent gating, no absolute paths, content-free observations, at-least-once
  delivery, idempotent inserts.
- **CSS:** new styles go in the owning insights modules under `src/styles/modules/` per
  `docs/shared/styling-architecture.md`: `insights.css` (badge dot, overlay) and `insights-memory.css`
  (the memory view, split out for the 800-line module cap; §9). No new tokens.
- **Tests:**
  - TDD;
  - rules and thinning as pure unit tests with synthetic sample sequences (each rule: fires, does not
    fire on a near-miss, resolves);
  - required regression cases:
    - **adopted mirror counted once:** one live adopted session held by both `TerminalService` and
      the catalog yields one mirror record and one estimate, and no `count-mismatch`. The adopted-only
      post-exit case (catalog still draining) likewise yields one record and no mismatch;
    - **missing renderer entry:** an eligible id in `expectedTerminalSessionIds` with no registry
      entry for 10 minutes opens `count-mismatch`, with the id in the evidence;
    - **lazy/restoring session:** a `restarting` session with `terminalSessionId: null` and no entry
      never opens `count-mismatch`;
    - **sleep/resume:** a run with open findings, then a one-hour suspend, then resumed samples with
      the same `appRunId`, stays one continuous run. Its findings stay open (not resolved by the
      sleep), streaks restart after the gap, and the heap-trend slope over awake uptime is unchanged;
    - **long suspension → thinning → worker restart:** five sampled awake hours, a 30-hour suspend,
      then one sampled awake hour, with hourly thinning run across the sleep (so all pre-sleep raw
      samples are aggregated and deleted), then a worker restart. The rebuilt `heap-trend` and
      `unattributed-growth` fits use all 36 trend windows and produce the same slope, r², and
      finding state (open/not open, no duplicate `open` line) as an uninterrupted worker fed the
      same samples. A companion case shows the fit distinguishes window minima that 30-minute
      aggregates cannot (`[100,103],[101,104],[102,105]` vs `[100,101],[102,103],[104,105]`);
    - **crash inference:** a run without `run-end` ends (crashed) only when a newer `appRunId`
      arrives;
    - **resize within a bucket:** samples of 10 000 × 80 and then 4 000 × 200 for one terminal in one
      30-minute bucket thin to `estFirst = estLast = estMin = estMax = 9.6 MB`. The historical table
      and chart over the aggregate never show the 24 MB that `rowsMax × colsLast` would give;
  - e2e: memory view renders with samples, badge lights on a seeded critical finding and clears on
    acknowledge, `memory-warnings.jsonl` gets the open line.
- Any task touching more than 3 files is split (user rule).

## 11a. Resolved after builder check (author's calls unless noted)

1. **Terminal kind.**
   - **Stored:** only `provider`; `label` and `command` are never stored (§5).
   - **Table kind column:** the agent provider, else `shell`. No new classifier is built.
   - **Display label:** resolved from live workspace state at render time, never persisted.
2. **Detached Insights window.** It is a second renderer: one process series, `insights window`.
   - It reports its own measured value through the same preload method, tagged
     `renderer: "insights-window"`.
   - Registry stats come only from the main window renderer. The 90 s staleness rule applies per
     renderer.
   - Whether it is open is recorded in the sample.
   - `unattributed-growth` and `heap-trend` exclude it.
   - `above-typical` and `absolute-ceiling` include it, since it is real app memory. The 30-min
     persistence in `above-typical` already absorbs opening it.
3. **Findings storage.**
   - A new table, `memory_findings`, in the insights store (schema bump, existing migration pattern):
     `finding_id`, `app_run_id`, `rule`, `severity`, `state`, `first_seen`, `last_seen`,
     `acknowledged_at`, `evidence` (JSON). It follows the observations retention (365 d).
   - **Acknowledge** is a new worker command (`memoryAck`) through the host. It is disabled in the UI
     when capture is off or the worker is unavailable.
   - **Wipe:** "delete insights data" also clears `memory_findings` **and truncates
     `memory-warnings.jsonl`**, so delete means delete. **Flagged for the user's review.**
   - Turning consent off stops sampling and rule evaluation. Existing findings stay readable until
     wiped.
4. **What "total" means.**
   - `footprint` results are stored as their own observation kind, `app.memory.footprint`, keyed by
     run and timestamp. Past runs therefore show the same numbers.
   - For charts and the `above-typical` / `absolute-ceiling` rules, GPU/helper values use the **last
     measured `footprint` value carried forward**.
   - **One carry rule** (`services/insights/memory/footprint-carry.ts`) serves live resolution,
     the series/peak queries and thinning, so raw and thinned history agree. A sample uses its run's
     latest successful probe **strictly before** it. A probe is stamped with the timestamp of the
     sample that triggered it and finishes after that sample was evaluated, so that sample stays
     approximate. Each result records the measured process's `creationTime`, and it carries only
     to a process with the same pid **and** creation time. A reused pid shows its own working set,
     labelled approximate, until the next probe. Rows written before `creationTime` was recorded
     cannot prove identity and are not carried.
   - Until the first `footprint` of a run, GPU/helpers are **excluded from rule totals** and shown as
     approximate in the UI only.
   - `heap-trend` and `unattributed-growth` use main and renderer only (measured every sample), so the
     5-minute footprint cadence can never cause step changes there.
5. **Run end, suspension and gaps.** A run is one launch: it ends only when that process ends.
   Missing samples alone never end a run.
   - **Run end** happens only when:
     - a graceful quit writes an `app.memory.run-end` observation; or
     - an observation with a **newer `appRunId`** arrives and the previous run has no `run-end`. That
       run is marked **crashed**, ending at its last sample.
   - A run with neither is **open**, however long it has been silent. Samples that later arrive with
     its `appRunId` simply continue it.
   - **Suspend/resume.** Main subscribes to `powerMonitor` `suspend` / `resume`, like
     `AppFocusCollector` does, and produces `app.memory.suspend` and `app.memory.resume` observations
     (same `appRunId`). The suspended interval is recorded with the run.
   - **Gaps.** Two consecutive samples more than **90 s** apart form a gap, whatever the cause (sleep,
     capture turned off, a stalled sampler). A gap:
     - **resets every duration-based streak**: the 3-sample `orphan-terminal` streak, the 10-minute
       `count-mismatch`, the 30-minute `above-typical`, the 5-minute `absolute-ceiling`, and the
       30-minute false-condition that resolves a finding. Each restarts from the first sample after the
       gap, so it never counts silent time as time the condition held, or as time it was false;
     - **does not resolve** any open finding and does not end the run;
     - for `heap-trend` and `unattributed-growth`, the fit's time axis is **awake uptime** (wall time
       minus suspended intervals), so sleep does not flatten or steepen the slope. The 6-hour window is
       measured in awake uptime. Gaps that are not suspensions stay on the axis as missing windows.
     - closes the current trend window early (§6), so no trend window ever straddles a gap.
   - At run end, all of that run's open findings resolve.
   - **`above-typical` baseline:** uptime buckets use awake uptime. Suspended time counts as neither
     uptime nor a gap. Runs whose **non-suspended** sampling gaps cover more than 10 % of their awake
     uptime are left out of the baseline. Crashed runs count up to their last sample. Open runs other
     than the current one are not "completed" and are excluded.
6. **Rule state survives worker restarts.**
   - On start, the worker rebuilds rule state for the current (latest open) run from the database,
     using only sources that are never thinned while they are needed:
     - open findings from `memory_findings`;
     - the run's suspend/resume observations, which rebuild the awake-uptime mapping;
     - the run's persisted trend windows (§6) covering the last 6 awake hours, however much wall time
       that spans. These feed `heap-trend` and `unattributed-growth` exactly as the uninterrupted worker
       would have;
     - raw samples since the last closed trend window, which reopen the in-progress window (always
       ≤ 10 wall-clock minutes, so within raw retention);
     - **durable rule state:** every duration streak (`orphan-terminal`, `count-mismatch`,
       `above-typical`, `absolute-ceiling`: key, start, sample count, held ms, last evaluated ts) and
       each open finding's 30-minute false-condition timer (accumulated false ms, last evaluated ts),
       as a plain-JSON engine snapshot with `asOfTs` (the last sample applied). Paused streaks and
       timers (§7) are part of it, so a renderer pause of any length survives a restart; replaying a
       fixed span of raw samples cannot bound such a pause.
   - **Checkpoints.** The worker keeps at most two snapshots per open run in the `meta` table, under
     `memory_rule_state:<appRunId>` (no schema change; delete-all removes the database): an **anchor**
     taken at least 60 min before the newest sample, and a **pivot** after it. After an in-order
     sample is applied, a pivot at least 60 min old becomes the anchor and the current state becomes
     the pivot; a new run starts with the empty state as its pivot. So the write is one small upsert
     about once per hour, in the post-commit apply path. A failed write logs one `monitor` line per run
     and never breaks capture. The row is deleted when the run ends. The read-only worker never writes.
   - **Restore.** Rule state is restored from the newest checkpoint that predates every sample it may
     lack, then every stored sample after the checkpoint is replayed in ts order, honouring gap
     resets. "May lack" covers a stored sample boot finds in no persisted window (never applied, or in
     the in-progress window) and a late sample whose rebuild did not finish: the worker saves the late
     sample's ts as `rebuildFrom` with the checkpoints in the same transaction as its window merge,
     and clears it once the rebuild is saved. If that transaction fails, neither commits and the
     merge is not applied in memory: one `monitor` line is logged and the next apply rebuilds from
     the database, where boot finds the sample in no window and applies it once. **Invariant:** a
     stored window never holds a sample that a stored checkpoint at or after it lacks unless a stored
     `rebuildFrom` at or before that sample covers it. Boot marks from the oldest unapplied sample in
     the same transaction as its window writes whenever a stored checkpoint is at or after it; if
     that fails, boot's windows stay in memory and those samples stay unmarked. Any later write of a
     window holding an unmarked sample commits with the marker or not at all (the monitor then
     rebuilds from the database on the next apply); a saved checkpoint row clears the unmarked state.
     A boot that cannot store its reconciled windows keeps the monitor dirty, so the next sample (or
     hourly pass) retries the reconciliation; hourly thinning waits until those windows are stored.
     Replaying from an older checkpoint is exact, only longer (at most about 2 h of samples).
   - **Late samples.** A late sample inside the last 60 min rebuilds rule state from the newest
     checkpoint before it (the anchor at worst), then evaluates the newest sample live, so a late
     sample that completes a streak opens it once. A late sample older than that span changes rule
     state only through trend windows: if it changes or creates a closed trend window inside the
     6-awake-hour horizon, the running worker rebuilds silently from the anchor, so its rule state
     equals what a restart would compute; otherwise rule state is left alone. Either rebuild saves new
     checkpoints, so a later restart starts from the rebuilt state.
   - **Fallback (known limit).** With no usable checkpoint (a database from before this change, every
     write failed, or a sample after the checkpoint already thinned into an aggregate, which needs the
     run to have gone 24 h without a checkpoint), the worker replays the last 60 min of raw samples
     from empty state, as before. A streak or timer paused for longer than that span loses its
     earlier accumulation once, in that case only.
   - A finding already open is never re-logged as `open`.
   - Rule evaluation never reads 30-minute aggregates; they serve only the dashboard.
7. **Badge click.** It opens the overlay in the main window on the memory tab. If the detached window
   is open, it focuses that window and switches it to the memory tab, which needs a `view` argument on
   the focus path in `insights-window.ts`.

8. **Implementation decisions (from the plan).** Numbers are the plan's decision numbers.
   - **Trend windows carry `ruleTotalMean` and `sampledMs` (Plan decision 1):** the `above-typical`
     baseline reads them because windows are keyed by awake uptime and never thinned.
   - **Reads with capture off (Plan decision 2):** a read-only worker, forked on demand, serves them,
     because with consent off there is no capture worker (master kill). It is killed after 30 s idle,
     and killed before enable and before delete-all. The read-only shell never migrates or writes. A
     store it cannot open (corrupt, locked) answers empty and logs once instead of crashing on every
     refresh. Verified by e2e.
   - **Badge hidden while capture is off (Plan decision 3):** acknowledge is disabled then (§11a.3),
     so a lit badge could not be cleared (§9). It is also cleared when the capture worker's re-fork
     gives up, since nothing evaluates then.
   - **Renderer identity from `event.sender` (Plan decision 4):** never from the payload, so a renderer
     cannot report as the other window.
   - **Attribution across all hydrated workspaces (Plan decision 5):** the terminal registry holds
     output for every hydrated workspace, so the report must too.
   - **Lossless late samples (Plan decision 6):** aggregates carry `sampleTs`, so a late raw sample is
     either already represented (dropped) or merged into its bucket, never lost or double-counted.
   - **Exactly-once application (Plan decision 7):** identity-based (sample ts within its run),
     including late samples, because "newest stored ts" cannot tell a late sample from a duplicate.
     Boot reconciliation is bounded by the 24 h raw retention. **Known limit:** a sample whose apply
     failed can be missed only if the worker stays down for 24 h. The plan's 60-min replay for
     streaks and resolve timers is replaced by durable rule-state checkpoints (§11a.6), because a
     renderer pause (§7) can hold a streak or timer longer than any fixed replay span.
   - **Detached-window labels from persisted restore state (Plan decision 8):** that window has no live
     workspace state (`snapshot.worktreeSessions[].processSessions`).
   - **Findings in e2e:** the seeded finding (test seam only) is engine-independent. It is persisted,
     logged and shown as `open` until acknowledged or the run ends.
   - **Consent off:** sampler and reporter stop is proven by unit tests (sampler stop, reporter
     disabled, IPC drop when not capturing). The e2e checks the host gate (no `app.memory` rows after
     consent off) and that the read-only worker does not write.
   - **Thresholds:** no change from the §7 starting values.
   - **Known limits:** delete-all kills the read worker without awaiting its exit before `rm`
     (Windows-only risk).

## 12. Left to the builder

- Exact file/module layout inside `services/insights/` and the dashboard widgets. Follow existing
  naming and role folders.
- Whether the renderer part rides on an existing insights preload namespace or a new
  `insights.reportRendererMemory`. It must be typed and must not carry content.
- Aggregation SQL and indexes. A schema bump is fine, following the existing migration pattern.
- How the e2e seeds findings (a test seam like the existing `crashWorkerForTest`).
- Tuning of the starting thresholds in §7, recorded here.

## 13. Follow-ups (not in this work)

- On-demand heap snapshot capture tied to a finding (approach C).
- Exposing findings through the ai-14all MCP server, so agents can pull them without reading the file.
- Windows/Linux exact per-process memory.
