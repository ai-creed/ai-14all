# Codex limit alert — usage-strip badge + flash

**Status:** Design approved (2026-12-03) via the interactive prototype
`docs/design-specs/2026-12-03-codex-limit-alert-prototype.html` (v6), iterated
with the user. Not yet implemented.

## Intent

Codex is the bottleneck for code reviews. When its 5-hour or weekly limit is
close or reached, the user must notice it without watching the usage popover,
so they stop starting work that will be blocked — and must notice when the
block lifts so they can continue.

Prerequisite (done, `c4595cbe`): the Codex gauge now reports real readings
(window-less "premium" snapshots ignored, per-window max merge).

## Goals

- Surface 80% and limit-reached (100%) crossings of the Codex 5h and weekly
  windows as an in-app badge on the session-header usage strip.
- Keep a limit-reached badge until its window resets; tell the user when it
  reset and how long ago.
- Identical behavior on macOS and Windows builds.

## Non-goals

- OS-native notifications (Electron `Notification`, dock bounce, taskbar
  flash). Rejected: per-platform drift between macOS and Windows builds
  (memory `mem-2026-12-03-alerts-are-in-app-indicators-not-os-cb6b2f`).
- Claude (or any non-native-limit provider) alerts. Claude logs carry no limit
  percentages; out of scope until revisited.
- Configurable thresholds, sounds, history of past alerts.

## Anti-goals

- Alerting for a level already exceeded when the app starts ("crossed while
  running" only).
- A badge that can be dismissed while Codex is still blocked.
- Guessed/derived limit values — only Codex-reported readings (telemetry
  decision `mem-2026-06-28-…-f916a9`).

## Approaches considered

| Approach | Trade-off | Outcome |
|---|---|---|
| macOS/OS-native notification from main (`CodexLimitNotifier`) | visible when app is in background; per-platform behavior | **Rejected by user** (Windows build drift) |
| Detect in the usage worker, new protocol message | detection next to the merge; needs protocol change; worker has no UI state | Rejected: more moving parts |
| **Pure alert logic + renderer hook over the existing `usage:snapshot` stream, badge in `UsageStrip`** | no main/worker/protocol change; ack/dismiss is UI state anyway; state resets on renderer reload | **Chosen** |

The alert state machine is pure, framework-free logic (feature `logic/`
folder), so the "durable logic outside React components" rule holds; the hook
only feeds it snapshots, the clock and user actions.

## Behavior

Inputs: `snapshot.codexLimits: LimitGauge | null` — per window
`{ percent, resetsAtMs }` — arriving with every `usage:snapshot` (≈ every sweep,
coalesced to ≥1.5 s, also when unchanged).

### Levels and badges

| Badge | Created when | Removed by | Strip ring |
|---|---|---|---|
| `▲ CODEX 5H 80% · resets 8:10pm` / `CODEX WEEK 80% · resets Mon 7am` (`--warning`) | the window's percent crosses from <80 to ≥80 while running | `×` (dismiss), or replaced by a higher level for the same window, or the window resets | 2.4 s opacity pulse until dismissed |
| `▲ CODEX 5H LIMIT · resets 8:10pm` / `CODEX WEEK LIMIT · …` (`--danger`) | percent crosses to ≥100 while running | **only** that window's reset (not dismissible). `✓` acknowledges: stops the pulse, badge stays steady | 1.4 s opacity pulse until acknowledged |
| `↻ CODEX 5H · reset 12m ago` / `CODEX WEEK · reset 2h ago` (`--success`) | a window whose limit badge was showing passes its reset | `×` | none |

- One badge per window (5h, weekly); a newer state for the same window replaces
  the older badge.
- "Crossed while running": the first gauge the renderer receives is the
  baseline and creates no badge. A later reading in a **new** window
  (different `resetsAtMs`, see tolerance below) compares against 0%.
- Limit held at launch: no limit badge (not crossed while running). *Builder's
  call, recorded:* a window observed at ≥100% at any time while running still
  produces the reset badge when it resets, because the reset is the actionable
  "continue work" signal.
- Reset detection: `now ≥ resetsAtMs` (timer; Codex writes no readings while
  blocked) **or** a reading whose `resetsAtMs` is in a later window. Same
  window = `resetsAtMs` within 10 min (matches `mergeCodexLimits`).
- Reset relative time updates live: `just now` → `12m ago` → `2h ago` →
  `1d ago`.
- **Weekly limit supersedes 5h:** while a weekly limit badge exists, all 5h
  badges are hidden and 5h crossings create none. After the weekly reset only
  the weekly reset badge shows; 5h tracking restarts from the current reading
  (suppressed 5h events are not replayed). Weekly 80% does **not** hide 5h
  badges.
- Unknown data: `codexLimits === null`, or a window with `resetsAtMs === null`
  (the gauge maps a missing window to `percent: 0`), is "no information" —
  never a crossing, never a reset.

### Interaction

- Badge body is a button: opens the usage popover; acts like the badge's own
  action (acknowledge for limit, dismiss for 80%/reset).
- `×` and `✓` are separate buttons with accessible names ("Dismiss CODEX 5H
  80%", "Acknowledge CODEX 5H LIMIT") and `title` tooltips.
- Strip ring color = most severe unacknowledged/undismissed warning/limit
  badge; none when only acknowledged or reset badges remain.
- `prefers-reduced-motion: reduce`: ring steady, no pulse.

### Setting

`usageTelemetry.codexLimitAlerts: boolean`, default `true`, checkbox in
Settings › Usage ("Codex limit alerts").

**Effective enablement** = `usageTelemetry.enabled && usageTelemetry.codexLimitAlerts`,
read from the renderer settings context (`useSettings`). Stopping the snapshot
stream is **not** relied on: `useUsageSnapshot`
(`src/features/telemetry/use-usage-snapshot.ts`) keeps the last snapshot
indefinitely and `UsageHost.setEnabled(false)` sends no invalidation, so a
cached `resetsAtMs` would otherwise still drive the reset timer.

- When effective enablement is **false**: all badges and the ring are cleared,
  the alert state (baseline, per-window tracking, observed-limit memory) is
  discarded, the reset timer is not scheduled, and incoming or cached snapshots
  are ignored — no crossing, no reset badge, even when `now` passes a cached
  `resetsAtMs`.
- When it turns **true** again (either toggle): tracking restarts as at
  launch — the next gauge received is a fresh baseline and creates no badge;
  the last snapshot cached from before the disable is not used as a reading.
- The gate lives in the pure logic (an `enabled` input / reset action), not
  only in the badge rendering, so hidden state cannot keep transitioning.

## Visual spec (current → target)

| Element | Current | Target |
|---|---|---|
| `.usage-strip` | `[W/M] [chart] [tokens/cost] [▾]` | adds `.usage-alerts` group before `▾`; `data-limit-alert="warning\|danger"` draws a 1px solid ring via `::before` in the alert token, pulsing opacity 0.35↔1 |
| Badge | — | square, 1px solid border in `--warning`/`--danger`/`--success`, `--panel-bg` fill, 10px `--font-ui`, label 600 weight, meta in `--text-muted`; action button separated by a solid 1px left border |
| Glyphs | — | Nerd Font via `.app-nf`: alert `nf-md-alert`, reset `nf-md-restart`, acknowledge `nf-md-check`, dismiss `nf-md-close` |
| Hover | — | `--secondary` background step (no alpha blend) |

No new tokens. CSS goes in `src/styles/modules/usage.css` inside
`@layer app.components` (styling architecture rules).

## Constraints

- No main-process, preload, IPC or worker-protocol changes needed.
- Settings: add the field to `UsageTelemetrySettingsSchema` (default) and the
  bare `UsageTelemetryPatchSchema`. No merge changes: `SettingsService.writeState`
  (`services/settings/settings-service.ts:125`) and `applyPatchLocally`
  (`src/app/hooks/use-settings.tsx:83`) already spread `usageTelemetry`
  generically, so a new top-level key passes through. Update the defaults `toEqual` test in
  `tests/unit/models/persisted-settings.test.ts`.
- Tests: unit tests for the pure logic (every row of the behavior table,
  supersede, baseline, unknown data, jitter, and the enablement gate:
  reach 100% while running → disable `usageTelemetry.enabled` (and separately
  `codexLimitAlerts`) → advance the clock past `resetsAtMs` with no new
  snapshot → assert no badges, no ring, no reset badge; re-enable → the next
  reading is a fresh baseline with no badge), component tests for the badge
  under `tests/unit/features/telemetry/` (not `tests/unit/components/`), and an
  e2e case extending `tests/e2e/usage-telemetry.spec.ts`.
- Conformance checklist (ux-design skill) in dark, light, warm and tui.

## Left to the builder

- Exact module/hook names and state shape.
- How the e2e drives readings (fixture Codex logs vs. injected snapshot).
- Whether the badge body opens the popover scrolled to the Codex limits row.
