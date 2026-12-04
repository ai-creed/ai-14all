# Changelog

All notable changes to ai-14all are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.11.0] – 2026-12-04

This release makes the Codex usage limits trustworthy and hard to miss. The 5-hour and weekly gauges report Codex's real readings again, and a badge on the session header's usage strip tells you when either limit is close, when it is reached, and when it has reset, so you stop starting work Codex cannot finish and know when to pick it back up.

### Added

- **Codex limit alerts on the usage strip.** When the Codex 5-hour or weekly limit crosses 80% while the app is running, a warning badge appears beside the usage strip and the strip pulses until you dismiss it. At 100% a limit badge appears with its reset time; it cannot be dismissed while Codex is blocked, and ✓ acknowledges it and stops the pulse. When the window resets, the badge turns into "reset 12m ago", counting up live, so you know you can continue. A weekly limit hides the 5-hour badges, since nothing can run until the week resets. Levels already exceeded at launch do not alert. Alerts are announced to screen readers, the pulse respects reduced motion, and they behave the same on macOS and Windows. Turn them off in Settings › Usage › Codex limit alerts (on by default).

### Fixed

- **The Codex limit gauges no longer drop to 0%.** Codex CLI 0.164 logs an extra rate-limit event with no 5-hour or weekly reading; it was taken as the newest reading and zeroed both gauges, and it was persisted, so it survived restarts. Window-less events are now ignored, and a saved one is discarded on load.
- **The gauges show the highest reading across concurrent Codex sessions.** Parallel sessions log readings that lag one another, so the gauge could jump back to an older, lower value. Readings for the same window now keep the maximum, a newer window still replaces an older one, and on launch the app reads every session from the last 5 hours instead of only the three newest.

## [1.10.0] – 2026-12-02

This release lets you see what ai-14all's own memory is doing: a memory view in insights records the app's footprint from launch to now, breaks it down by process and by terminal, and flags leaks and abnormal growth with a quiet badge and a log agents can read. Code navigation gains Find References and method-aware definitions, terminal scrollback now survives every remount, and the selected terminal is marked by its header instead of a coloured border.

### Added

- **Memory in insights.** A new memory tab charts ai-14all's own memory over each run, from launch to now — main process, renderer, GPU and helpers — against your typical range at the same uptime, with earlier runs a click away. A terminals table estimates what the app holds for each session (in the renderer and in the main-process copy) next to a "not attributed" remainder, so nothing is double-counted. CLI processes running inside terminals (claude, codex, shells) are separate processes and are not counted. Sampling is part of insights capture: it follows the same consent setting, stores only provider names and ids — never terminal titles, commands or paths — and is deleted with the rest of insights data.
- **Leak and abnormal-usage findings.** Insights checks every sample against a small rule set — orphaned terminals, terminal count mismatches, a steady JS heap climb, unexplained growth, usage well above your typical range, and an absolute ceiling — and records each finding with its evidence. Findings survive restarts without being logged twice, and can be acknowledged.
- **A quiet memory badge.** When a warning or critical finding is open, a small dot appears on the Insights chip; hovering it gives a one-line summary and clicking it opens the memory tab. No toast, no sound.
- **A memory warning log for agents.** Every finding is written as one JSON line to `logs/memory-warnings.jsonl`, and each finding in the dashboard carries a reference to its line, so an agent can investigate later from the evidence alone.
- **Find References.** Call sites of a symbol can be found from the code viewer and shown in a peek, answered from the local ai-cortex index.

### Changed

- **The selected terminal is marked by its header.** Instead of a coloured border, which read as noise beside its neighbours, the selected pane's header carries a soft band that sweeps left to right while you type and rests as a faint wash when focus is elsewhere. Pane borders stay neutral. With reduced motion on, the band does not move.
- **Go to definition understands methods.** Definition lookups use the receiver at the call site to rank the right method first, and methods are now reachable at all where they were missed before.
- **Code navigation follows the index live.** The viewer refreshes when the ai-cortex store changes on disk, and re-ingests after a dirty reindex instead of keeping stale results. Diagnostics are available behind `AI14ALL_DEBUG`.

### Fixed

- **Terminal scrollback survives remounts.** Switching workspaces or panes rebuilt each terminal from a 256 KiB replay buffer, which could drop the one-time modes a full-screen program such as Codex sets at startup — leaving its pane unable to scroll. Each session now keeps its terminal alive across remounts, so history, scroll position and modes come back exactly as they were. Terminals are released when their session, workspace or worktree is removed.
- **No more repeat phone pings while clicking through worktrees.** Selecting a worktree cleared its attention, and the next identical state read as new and woke the phone again. The same state now re-arms only after 10 minutes; a different state still fires immediately.
- **Stale red states leave the workspace report.** A waiting or failed state that the sidebar had already cleared, or that had gone quiet, stayed red in the report other tools read. The report now retires it by the same rule as the sidebar.
- **Fewer false terminal attention alerts.** The classifier now looks for explicit prompt and failure signatures only.

## [1.9.1] – 2026-07-31

A patch release for an insights dashboard that could get stuck showing a store-read error in a long-running app, and for a review-pane chip that sat on top of the filename beside it. Most of this release's commits are internal: a fixture-driven pipeline for recording the hero video, which ships no app code.

### Fixed

- **The insights dashboard no longer gets stuck on "could not be read".** In an app left running for hours, opening insights could show the store-unavailable state permanently — retry did nothing — while the insights database was demonstrably healthy. The failing subsystem was token usage, and two defects composed. A batch step ran inside a callback the surrounding promise had already returned from, catching nothing and rejecting nothing, so an ordinary filesystem error — an agent CLI rotating its log out from under a sweep — became an uncaught exception that killed the usage worker outright. The host registered no exit handler, so the dead worker's handle stayed non-null: reads sailed past the liveness guard, posted into a closed pipe, and could only settle by timing out, which the dashboard renders as its error state. And because retry re-ran the same dead read, the state was absorbing. The worker is now supervised — the host notices the exit, settles in-flight reads, and re-forks while capture is enabled, bounded at five consecutive failures so a worker that always dies cannot spin forever. Sweep failures are recoverable rather than fatal: a per-file pass is now all-or-nothing (a mid-file failure used to leave tokens counted against an un-advanced offset, so every retry re-counted the same lines, compounding without bound), a file that fails three times running is quarantined instead of stalling the sweep, and a file that vanishes or turns unreadable mid-read is left for the next pass with its offset intact rather than silently skipped.
- **The dashboard error names the store that actually failed.** Three of the five paths into the error state are token-usage reads, but every one of them blamed "the local insights database" — which sent a real bug report at the wrong subsystem. Usage failures now read "token usage unavailable"; only genuine insights-store failures name the insights database.
- **The "Mark viewed" pill no longer overlaps the filename.** In the review and commits file lists, the chip's opaque background covered the unreviewed row's status glyph by a few pixels, leaving a clipped fragment poking out beside it; reviewed rows have a shorter label and cleared it, which is why it survived. The row's right reserve is now sized to the chip's measured footprint, so long names truncate beside the chip instead of sliding under it. Purely a spacing value — no color, radius, or chrome change, verified identical in all four themes.

## [1.9.0] – 2026-07-30

This release adds insights: a private, local record of how you actually use the app — focused time, ai-whisper workflow runs, token burn — and a dashboard to read it, either as an in-app overlay or as its own detachable window. Capture is a default-on sub-setting of usage telemetry with a one-time notice, everything stays in a local database that never leaves the machine, and one action deletes all of it. Paired phones also gain a visible push wake, so a backgrounded phone can be told a terminal wants attention.

### Added

- **Local insights capture.** A local SQLite store records app focus/idle spans and archives ai-whisper workflow runs, behind a `usageTelemetry.insights` sub-setting (default-on) with its own Settings toggle, a one-time first-capture notice, and a delete-all action that clears the store and restarts capture cleanly. Capture is consent-gated at capture time — disabling it stops collection immediately and drains what is in flight. The collector survives a worker crash through a bounded at-least-once outbox with replay-before-pending on respawn, writes are idempotent and payload-allowlisted, and retention prunes observations and coverage in lockstep on UTC-day rollover.
- **The insights dashboard.** Reachable from the chip bar and the command palette, over today / 7d / 30d / all. The overview shows app time as an area chart, rhythm as average focused minutes per local hour, ai-whisper runs by status, and token burn per day; a workspaces view breaks the same period down per worktree. The footer states honestly how much of the selected range the local store actually covers, so a partial history reads as partial rather than as a dip, and the empty, loading, and error states are distinguishable surfaces rather than an empty chart.
- **A detachable dashboard window.** The dashboard pops out into its own window — a singleton, opened at the app's size, remembering an in-session resize — and reattaches to the overlay on demand. It closes with the main window rather than stranding itself.
- **Exact-range token-usage queries.** The usage worker answers an exact-range rollup query, and any renderer window can pull it over a correlated `usage:queryRange` request. Day walks re-normalize across DST boundaries and snap to day-aligned windows, and all-history reads emit sparse days, so an "all" total is exact rather than truncated at a span cap.
- **Visible push wake for a backgrounded phone (push-wake v2).** A content-free push notification wakes a paired phone when an agent wants attention, gated by a two-detector watcher — attention state plus a generation-bound live-connection signal, so a phone already connected is not woken — with every decision recorded in an exact audit log.

## [1.8.2] – 2026-07-28

A small release that rebuilds the paired-phone view in Settings around what each device is actually allowed to do, and adds a third way for a phone to reach its host.

### Added

- **Tailscale is offered as a direct reach candidate.** The pairing offer now advertises the host's auto-detected Tailscale IPv4 — and `XBP_REACH_HOST` when set — alongside the LAN address and the relay, so a phone off the home network can connect directly instead of falling through to the relay.
- **A `control:inspect` row in the ledger.** The paired-device view said a phone could type into terminals while saying nothing about it reading them — `control:inspect` is what grants reading agent terminal output, and every phone paired since the input release already holds it. It now states itself, next to the write grant it pairs with. There is no switch: re-pairing is the only way to change it, and the row says so rather than implying a control that does not exist.

### Changed

- **The paired-device card is a capability ledger.** Each capability the device holds is its own row, stating what it actually permits; the ones that can be disarmed live carry a switch, and the ones that cannot are plain facts rather than dead controls. A switch now reverts if the setting fails to reach disk, so it can never sit showing "disarmed" while the host is still armed. The relay URL moved into a disclosure at the bottom of the panel — set-once and empty for most people, it should not outrank the device card — and unpair is quieter: still destructive, no longer the loudest thing on screen. The panel is sized to the pairing flow, so pairing does not clip at the bottom.

## [1.8.1] – 2026-07-27

A patch release for two ways the app could get stuck: a throwaway shell that survived its own close confirmation and wedged on screen, and a macOS update that hid the window instead of installing.

### Fixed

- **Confirming "Close shell?" no longer strands a dead throwaway shell.** Closing an expanded throwaway shell (⌘⇧T) while the close confirmation was enabled left the popover on screen, wedged: close, minimize, and pin all did nothing, and only restarting the app cleared it. Two causes, both fixed — the confirmation dialog shared a React key with the popover that raised it, so the reconciler dropped the popover's fiber without ever removing its DOM node; and because the dialog and its scrim are portaled outside the popover, opening the confirmation read as a click _outside_ the shell and minimized the very popover it belonged to. Dismissing the confirmation any way at all — Close, Cancel, the scrim, or Escape — now behaves.
- **macOS "Restart now" installs the update instead of hiding the app.** Once an update had downloaded, pressing Restart now hid the window and kept running the old version; the only way to get the new one was to force-quit and reopen. On macOS the updater closes windows _before_ the app's "before-quit" fires, so hide-on-close read the install as an ordinary red-X close and cancelled the quit. The quitting flag is now also raised by the native "before-quit-for-update", and an update quit interrupted by the unsaved-editor prompt is resumed rather than restarted — re-invoking the installer would register Electron's window observer twice. Cancelling that prompt leaves the app running as before, with the downloaded update still applied on the next real quit.

## [1.8.0] – 2026-07-26

This release gives a paired phone hands, not just eyes: typing on the phone now drives the terminal it's watching — behind a new per-device grant, a host-side disarm switch, and a full audit trail — and the phone can reach its host from anywhere through a self-hosted blind relay instead of only the home LAN. It also restores the whisper integration under ai-whisper 0.16.

### Added

- **Type into terminals from a paired phone (host side).** The Phone Bridge now accepts keyboard input for the terminal a phone is watching (command-contract v8 `pty-input`): named keys are translated to bytes on the host — never trusted from the wire — written atomically only if the target session is still live, and every input lands in the audit log as a single semantic entry. The whole path sits behind a new per-device `control:pty-write` grant; existing pairings must re-pair to acquire it (fail closed). The host also discloses each pairing's live grant set to the phone (`session-report.grantedScopes`), so the phone shows its input dock only when the grant is really held. The phone-side input dock ships with ai-xavier.
- **A live disarm switch for phone input.** Phone typing is armed by default once granted, and a switch on the paired-device card — mirrored by a permissions label — disarms it instantly without dropping connectivity: the kill-switch gates capabilities, not the connection, so watching keeps working while input is off. The setting (`phoneBridge.ptyInputEnabled`) persists across restarts.
- **Reach the host from anywhere via a self-hosted relay.** The pairing offer now advertises an ordered list of connect URLs — LAN first, relay second — and the host dials out to register with a blind relay on your own server (challenge-response registration with jittered-backoff retry), which splices sockets and forwards sealed bytes it cannot read. Configure the wss-only relay URL in the phone-bridge settings panel; it applies live, and a status line shows the registration state (registered / retrying / off).

### Fixed

- **whisper 0.16 no longer breaks the collab integration.** ai-whisper 0.16 bumped its state-db schema to v8, which tripped ai-14all's fail-closed compatibility gate: the plugin read as incompatible, the "collab · ready for workflows" pill vanished, and the agent launcher chips silently plain-spawned instead of mounting into the collab. The gate now accepts v8, and archived collabs (0.16's purge keeps their ledger rows) are hidden from live reads so they cannot resurface as stale workflow state.

## [1.7.0] – 2026-07-22

This release hands a watching phone real control of the terminal it's viewing: the host resizes the actual PTY to the phone's screen so full-screen TUIs repaint natively at phone width, terminal history arrives newest-first and backfills as you scroll, and the desktop clearly shows — and can instantly take back — a terminal a phone is driving. Under the hood, the app's entire stylesheet moved from two monolithic files into feature-owned modules, and beta releases now clear the same gates as stable.

### Added

- **Terminals resize to the watching phone.** When a paired phone watches a terminal, the host now resizes the real PTY to the phone's geometry (command-contract v7 `set-watch-viewport`), so full-screen TUIs repaint natively at phone width instead of inheriting the desktop's line breaks. Typing on the desktop instantly reclaims the terminal, switching away from the app hands it back to the watching phone, and ending the watch restores the desktop's geometry — even across a mid-watch terminal restart, which migrates the watch to the new terminal instead of dropping it.
- **The desktop shows when a phone is driving.** While a phone owns a terminal's geometry, the desktop pane freezes at its last desktop-width frame and wears a phone-watching chip; output arriving in the meantime collects in an expandable pleat below the frozen view, so nothing is lost and mangled reflow is never shown. Panes opened mid-watch join the frozen state correctly.
- **Phone terminal history loads newest-first.** The phone-facing PTY stream serves the latest screenful immediately and pages older history in on scroll-up (command-contract v6 backward channel, `cursorBefore`/`moreBefore`), replacing the old front-to-back replay. Phones still on earlier contracts keep working.

### Changed

- **The monolithic stylesheet is gone.** shell.css and tui.css were split into feature-owned CSS modules over a consolidated theme-token core, with an architecture guard and a four-theme pixel-diff visual gate keeping the refactor honest — no visual change intended, and the gate agrees.
- **Beta releases clear the same bar as stable.** Beta now runs stable's full pre-flight (frozen install, lint, format, typecheck before tests) and forces the Electron ABI rebuild before packaging; stable gains the full e2e step that previously only beta ran.

### Fixed

- **PTY fixture generator: no more silently truncated history.** The dev-only fixture generator stopped its backward-page walk at a hard 10,000 iterations, so a very long retained scrollback could yield an incomplete fixture that still claimed completion. The walk is now bounded by the retained buffer itself and fails loudly if it doesn't converge.

## [1.6.0] – 2026-07-18

This release makes terminal slots self-describing and destructive actions deliberate: every slot header shows which agent it runs and whether it's half of a whisper collab, Restart and Close ask before killing a live shell, and a two-level border highlight shows exactly which terminal your keystrokes reach. Under the hood, the phone-facing PTY stream now records how lines wrap, so a paired phone can reflow terminal history faithfully at its own width.

### Added

- **Terminal slots show who's running in them.** Each slot header now carries the agent provider's logo — a monochrome mark tinted with the provider's brand color — so a glance tells claude from codex from ezio (which wears the in-house 14all mark). Plain shells stay unadorned.
- **Whisper collab pair indicator.** When a shell hosts a `whisper collab mount` session, its header shows a link glyph whose tooltip names the exact pair (`collab: a ⇄ b`) once both agents are bound — and reports "ready for workflows" — or `waiting for peer` while its partner is still unbound.
- **Restart and Close ask first.** Killing a live shell — a slot's Restart or Close, or a floating shell's Close — now shows a confirmation dialog with a per-action "don't ask again" checkbox. The opt-outs persist across restarts and can be re-armed any time from Settings; idle slots skip the ceremony entirely.
- **A visible keyboard target.** The terminal slot that will receive your typing wears a bright border; a slot that is active but not keyboard-focused dims to a softer tint of the same accent — so "where do my keystrokes go" is never a guess.
- **Wrapped-line metadata on the phone PTY stream.** The headless terminal mirror now records which rows are soft-wrapped continuations (command-contract v5, `PtyRow.wrapped`), so the phone viewer can reflow long lines at its own width instead of inheriting the desktop's column breaks. Phones still on the v4 contract keep working — the flag degrades cleanly.
- **PTY capture and fixture tooling (dev only).** Dev builds can tee raw session bytes to disk (`AI14ALL_PTY_CAPTURE_DIR`; packaged builds are gated inert), and a new `fixture:pty` generator turns a capture into the wire-envelope fixture artifact the phone render tests replay — one real captured session now ships in the repo as that fixture.

### Changed

- **Slimmer terminal borders in the TUI theme.** Terminal slots drop to 1px borders (the deliberate 2px chrome stays everywhere else), and the collab glyph picks up the theme accent.

### Fixed

- **Stale-session events can no longer haunt a restarted shell.** Exit, error, attention, and output events from a killed terminal session are now dropped unless they still match the process's current session — closing a race where restarting a shell could mark the fresh session "exited", flip its attention state, or silently bypass the new close confirmation.
- **Settings writes no longer flicker on slow disks.** Optimistic settings updates (used by the new confirmation opt-outs) only adopt the service's merged result when it is the latest issued write and no other write is in flight, so rapid toggles can't rewind each other.

## [1.5.0] – 2026-07-18

This release teaches the Phone Bridge to show, not just tell: a paired phone can now watch the actual terminal of any agent in a session (read-only, behind a per-device grant), the pairing dialog is rebuilt as a single state-driven view, and ezio usage telemetry finally reports real numbers by reading the engine's native session store.

### Added

- **Watch agent terminals from a paired phone (host side).** ai-14all now serves read-only terminal inspection over the Phone Bridge: every agent PTY is mirrored headlessly in the main process — full 10,000-row scrollback, colors and styling preserved — so a phone can replay what happened while you were away and then live-tail, even for panes not currently visible on the desktop. The whole surface sits behind a new per-device `control:inspect` grant, the protocol defines no input path (read-only by construction, not by policy), and every subscription and row pull lands in the audit log. The phone-side viewer ships with ai-xavier.

### Changed

- **The Phone Bridge dialog is one state-driven view.** Pairing now flows through a single panel driven directly by main-process status: QR, SAS confirmation, the paired-device list, and fault states are all views of the same machine. Cancel now actually cancels an in-flight pairing on the host, the SAS clears on both confirm outcomes, the last error is shown instead of a dead end, and the dialog wears the TUI styling.
- **The review pane goes easier on worktree resolution.** A resolver miss now retries at most once per cooldown instead of refreshing on every miss.

### Fixed

- **ezio usage is counted again — including whisper-mounted sessions.** The usage telemetry driver now reads ezio's engine-native session store, which every session writes, instead of the CLI recorder's store, which whisper-mounted sessions never wrote — so days of real usage were invisible and the usage chip reported absurdly low totals. Billable input now correctly excludes cached tokens, and a one-time ledger migration removes a bogus development smoke-test entry that had inflated one day by 1.33M fake tokens. Existing history from other providers is untouched.

## [1.4.0] – 2026-07-13

This release is about reading: markdown files open as rendered documents in a real reading font with theme-native, contrast-checked code blocks; images get a proper preview; and the review pane picks up an undo for deletes, a keyboard path for edits, and a slimmer minimap that jumps where you click. The bundled agent skills grow eval suites, version-guarded installs, and a gentler uninstall.

### Added

- **Markdown files open as rendered preview.** Selecting a `.md` file in the file viewer now shows the rendered document by default, with a `[Preview │ Source]` toggle to reach the editor (a dirty-guard protects unsaved edits when switching back). The tree's right-click preview is retired — selecting the file _is_ the preview. Commit- and changes-list previews keep their modal.
- **Image preview.** Selecting an image (png/jpg/gif/webp/svg…) shows a minimal centered preview with filename, dimensions, and size — instead of base64 noise in the editor. Capped at 20 MB; SVGs render inertly so scripted SVGs can't execute.
- **A reading font for markdown.** Rendered markdown uses Hanken Grotesk (self-hosted) with GitHub-style typography: real heading sizes, list markers, task-list checkboxes, horizontal rules, zebra-striped tables, and contained images — restoring everything the CSS reset had silently stripped. Code keeps the terminal font.
- **Theme-native code blocks.** Syntax highlighting in markdown now draws from per-theme tokens (dark, light, warm, tui) instead of a hardwired dark palette — no more cold blue-black code boxes on the warm theme — and every token color clears a WCAG 4.5:1 contrast gate enforced by a unit test.
- **Undo for comment delete.** Deleting a review comment shows an undo toast (~6 s) that restores the exact comment — same id, status, and timestamps.
- **Keyboard edit for comments.** `e` on the focused comment thread now opens the edit box (previously it only scrolled); Escape and Enter behave symmetrically across draft and edit modes (Enter saves, Shift+Enter breaks a line, Escape confirms before discarding changes).
- **Calibrated bundled skills with eval suites.** The two companion skills (`ai-14all-fix-review`, `ai-14all-session-status`) now ship their M5d-calibrated content (versioned 0.1.0), and their evaluation suites live in the repo guarded by a new skills QA CI gate (shakespii lint + deterministic checks + version-bump discipline).

### Changed

- **Slimmer, smarter review minimap.** The comment minimap column shrinks from 46 px to 24 px, cluster counts render inside the dot, clicking a dot jumps to the comment _and_ opens its flyout, and dots carry screen-reader labels.
- **Keyboard flow survives comment actions.** Submitting, saving, cancelling, or deleting a comment returns focus to the diff editor, so `j`/`k`/`e`/`x` keep working without a mouse click.
- **Session-note preview matches the file viewer.** The note sheet renders through the same markdown pipeline (typography, reading font, themed code blocks included).
- **Version-guarded skill installs.** The agent-skill installer compares semver versions before writing and never downgrades: an equal installed copy reports "Already up to date", a newer one reports "skipped — newer version installed", and the install dialog shows these statuses instead of a blanket "Installed".
- **Softer skill uninstall.** Uninstalling now removes only the files the app wrote (`SKILL.md`), preserving anything else in the skill directory — such as locally installed eval suites — and removes the directory only when empty.

### Fixed

- **Duplicate comments on double-submit.** The save button and Enter stay disabled while a comment create or edit is in flight.
- **Missing minimap dots in commits mode.** Opening a file in commits mode now renders its comment dots immediately (the minimap tracked editor registration lazily and could latch an empty state).
- **Changes-mode diff states.** Loading and error states now show instead of falling through to a misleading "Select a file…" empty state.
- **Hardened file access.** All file-viewer reads and writes (including the new image path) verify symlink-resolved containment inside the worktree, closing parent-directory symlink escapes.

## [1.3.0] – 2026-07-10

This release introduces the Phone Bridge: pair your phone with ai-14all over your local network and keep an eye on your agent workflows away from the desk — get woken by a push notification when a workflow needs you, and, with explicit per-device grants, pause, resume, or stop it from the phone. Samantha's spoken session reports now ride a canonical structured contract, and terminal layouts tidy themselves when shells close.

### Added

- **Phone Bridge (off by default).** A LAN-only bridge between ai-14all and a paired phone. Pairing is QR-initiated and confirmed with a short authentication string (SAS); device identities and pairings live in safeStorage-encrypted stores that fail closed when encryption is unavailable; every bridge action lands in an append-only audit log; and a kill switch drops the host instantly. A new Phone Bridge settings panel shows bridge status, drives pairing, and lists paired devices. Everything sits behind a `phoneBridge.enabled` setting — disabled (the default) means no host and no LAN listener at all.
- **Push-wake notifications.** When a workflow transitions into needing you, the bridge sends a content-free push notification to wake the paired phone. Tokens are stored encrypted (one slot, cleared on unpair or replacement), dead tokens are cleaned up automatically, sends are retried with a bound, and every send is audited. Gated by `phoneBridge.pushWakeEnabled` (on by default, within an enabled bridge).
- **Remote workflow control with per-device grants.** A paired phone granted the acting capability can pause, resume, or stop a running workflow; actions on terminal-state workflows are refused, pairings made before this release stay read-only until re-granted, and every lifecycle action is recorded in the acting audit with its channel and route.
- **Unpair a phone.** A confirmed Unpair action in the Phone Bridge panel forgets the device: its session is de-authorized, its stored push token is cleared, and re-pairing starts from scratch.
- **Terminal layouts reorganize themselves.** Closing a shell now auto-reorganizes the remaining terminal panes instead of leaving a hole.

### Changed

- **Samantha's spoken session reports are assembled from a canonical structure.** Session reports are now built as structured data on the shared command contract and rendered to speech from that structure, the observe assembler emits structured per-worktree data, and status snapshots ride the `ai-14all.supervisor` v1 envelope — groundwork for richer voice and remote surfaces sharing one report shape.

### Fixed

- **Closing the window with the red X no longer strands the app on macOS.** Clicking the Dock icon reopens the window as expected.
- **Code-nav previews survive cortex availability changes.** Toggling the cortex plugin no longer disposes open preview models mid-session.

## [1.2.0] – 2026-07-06

A feature release on two fronts: your workspace now comes back the way you left it — settings, open workspaces, and agent conversations survive a restart — and the sidebar's attention signals got smarter about ai-whisper autonomous workflows and agent self-reporting.

### Added

- **Persistent app settings.** Theme, terminal font size, and your session-restore preference now persist across restarts through a dedicated settings store (atomic writes, first-run seeding from prior state) and a Settings dialog.
- **Restore your workspaces on launch.** ai-14all reopens the workspaces you had open — the previously selected one immediately, the rest hydrated lazily in the background — governed by a restore-depth preference so you can choose eager terminals, state-only, or a clean start.
- **Resume agent conversations after a restart.** Agents can register how to reopen their exact conversation via a new `register_agent_session` MCP tool; after an app restart or a shell relaunch, ai-14all offers to replay that resume command (setting-gated, with a manual affordance on the session card). Resume commands are validated against a strict character allowlist so only safe, replayable invocations are stored.

### Changed

- **The sidebar stays quiet during ai-whisper autonomous workflows.** While a workflow is running or paused, redundant "needs you" attention from MCP status reports and terminal heuristics is suppressed — the workflow lens is the sole authority, so only an escalation (needs a human) or completion surfaces attention. There is nothing to act on during an autonomous run until it escalates or finishes.
- **Agent self-reporting mutes duplicate terminal heuristics.** Once an agent reports its status over MCP, ai-14all stops second-guessing it from terminal output for that agent's processes; plain shells (builds, tests) in the same worktree keep their own error/failure detection.
- **One unified agent-detection mechanism.** Detection of claude, codex, ezio, cursor, and antigravity now runs through a single code path, so every provider consistently gets the output classifier, lifecycle signals, and the provider badge — previously ezio and whisper-mounted sessions silently missed out.
- **The session-status skill skips status pushes during workflow turns**, cutting redundant `report_session_status` calls (and their token cost) when the app's workflow lens is already tracking the run.

### Fixed

- **The sidebar footer no longer crowds.** The Load workspace button and the icon actions (theme, help, settings) now sit on their own rows.

## [1.1.1] – 2026-07-04

### Fixed

- **The sidebar workflow status card no longer vanishes after upgrading ai-whisper to a schema-v7 build.** ai-whisper 0.12.x bumped its state-db read-contract version from 6 to 7 (a purely additive change: two new duo tables). ai-14all pinned support to v6 exactly, so the probe reported the plugin incompatible — the whisper driver never started and the store reader refused all reads, leaving running workflows with no status card. The supported schema range is now 6–7, with regression tests covering v7 acceptance at both gates, and v8 ("update ai-14all") / v5 ("upgrade whisper") rejections.

## [1.1.0] – 2026-07-03

A polish release centered on first-run guidance and session-view UX hardening: new users get a guided tour and passive hints, the terminal gains a real font-size control, and the sidebar's attention signals, tooltips, and agent launchers were refined.

### Added

- **A first-launch guided tour and passive coachmarks.** On first run — once a repository is loaded — a four-step spotlight tour introduces the core workflow (isolated sessions, mounting an agent, the "needs you" signal, and in-window review), then hands off to passive coachmarks that surface **one hint at a time** (plugins, token usage, settings, the command palette) and stay gone once dismissed. The tour is armed only for genuinely new profiles — an upgrading install with existing workspaces is silently marked seen — and both the tour and hints can be replayed from **Help → Show Welcome Tour / Reset Onboarding Hints**.
- **A user-adjustable terminal font size.** Terminal text size is now a persisted, global preference driven from the View-menu zoom accelerators and applied live to the panes.
- **A color-independent "needs you" signal in the sidebar.** Action-required rows carry a non-color "needs you" badge so attention no longer depends on color alone, and every truncated sidebar row now shows its full text via a hover tooltip.
- **Clearer agent launchers.** The per-agent launch chips gained a plus glyph and a resting fill so they read as actionable, and the collab status pill is de-boxed to sit more quietly in the header.
- **An explicit workflow status word in the sidebar lens.** The workflow lens spells out its state (completed / halted / …) in the status color rather than relying on the dot alone.

### Fixed

- **View-menu zoom items no longer collide with the terminal font-size accelerators.** The built-in Electron View zoom entries were removed so the terminal shortcuts own those keys.
- **Sidebar tooltips no longer intercept clicks.** The tooltip popper wrapper and content could swallow clicks on adjacent controls; both are now click-transparent, and the "needs you" tag text is vertically centered.

## [1.0.0] – 2026-07-01

The 1.0 milestone: ai-14all graduates from the 0.x line to its first major version. This release is dominated by a workspace-sidebar rework, a light/dark/warm theme overhaul, and the adoption of the aicreed brand mark.

### Added

- **A redesigned workspace sidebar built around a git-tree rail.** Repositories are now collapsible groups with a git-branch glyph and a persisted expand/collapse state, and worktrees and workspaces read as a clear type ladder. A slim mini-rail keeps the tree legible when the panel is collapsed, collapsed workspace rows show a session count and an attention dot, and the global footer gains a palette theme switcher.
- **A three-tier session-attention model in the sidebar.** Sessions surface as a calm active ring, a dot-only "ready" tier, or an action-required tier, with stale and cleared running-process reasons retired so the ring lights up only when something genuinely needs you. Quiet sessions show a relative quiet-age ("quiet 3m"), and collapsed workspace rows roll their sessions' attention up into a single indicator.
- **A slimmer workflow lens on the rail.** Each workflow card shows its type and artifact over a phase line, with status as an inline dot and a "ready" badge, nested on the rail — dropping the older done badge and heavier chrome.
- **Per-worktree process-list collapse.** The process list collapses to its top row with an inline expand, and the expanded/collapsed choice persists per worktree.
- **The aicreed brand mark is now the app logo,** with light and dark variants, alongside Nerd Font git-branch and palette glyphs used across the chrome.

### Changed

- **A full light / dark / warm theme overhaul.** All three themes now render with square corners (`--radius: 0`), solid neutral pane-separator borders, and Symbol Nerd Font icons, porting the TUI theme's traits across the board. The light theme was pushed from WCAG AA to AAA legibility.
- **The review rail holds up in narrow layouts.** The rail's file column is sized responsively (`minmax`) so it can't overflow a cramped review area, long file names ellipsize instead of pushing controls out of view, and the per-row "Viewed" toggle now floats inline at each file's top-right corner — retiring the separate header mark-viewed control.
- **Plugin dialogs lead with benefits.** The install dialog opens with a benefit-first description and per-plugin pitches, the Agent CLIs list is collapsible with a found-count summary, and the incomplete-install banner and its installer copy were rewritten in plain language.
- **Usage analytics moved to per-event ezio timestamps.** The ezio driver now stamps each event from its own per-line timestamp (NaN-safe) rather than the file mtime, the month scope is a rolling 31-day window, and the month popover chart carries date labels.

### Fixed

- **Review file rows no longer overflow their grid.** Rows can shrink in the commit-files grid so names ellipsize, and the rail header slot maps its `1fr` track to the scroll list, keeping the layout stable.
- **Sidebar layout hardening across themes.** Collapsed selection markers stay centered and single-boxed in every theme, worktree titles and branches ellipsis-clamp, header separators no longer bleed, and chrome icons recede at rest so the no-background hover highlight reads clearly.

## [0.11.2] – 2026-06-30

### Added

- **Intel Mac support via a universal build.** macOS releases now ship a universal (Intel + Apple Silicon) build alongside the native arm64 build, so Intel Macs are supported for the first time. The in-app auto-updater is arch-aware — Apple Silicon keeps pulling the slim native arm64 build while Intel Macs pull the universal build, both from one update manifest. A CI slice gate statically verifies (via `lipo`) that the universal binaries carry both CPU slices before any release is published. Resolves [#9](https://github.com/ai-creed/ai-14all/issues/9).

## [0.11.1] – 2026-06-29

### Added

- **A redesigned usage chip and analytics popover.** The token-usage chip now renders a dense stacked chart inline, and clicking it opens a popover with a four-way scope toggle — Session, Week, Month, and All-time — each showing a coherent period total, a per-provider breakdown, and a notional blended-rate cost. The daily chart carries weekday labels with the current day highlighted, and "Week" now means a rolling trailing seven days — always seven columns with today on the right — instead of a calendar week that looked empty on a Monday.
- **A native Codex rate-limit gauge.** When you use Codex, the popover surfaces its native usage limits — the rolling 5-hour primary window and the weekly secondary window — read straight from Codex's own logs. The gauge persists across restarts and is recovered from the logs on launch, so it survives an app restart instead of disappearing until the next limit event.
- **Lifetime token accounting that survives restarts.** Usage is now persisted as a durable day-by-day ledger, so All-time totals accumulate across runs instead of resetting each launch. Tokens are attributed to the repository they were spent in: historical and deleted worktrees roll up under their repo's workspace, and a sibling repository that merely shares a parent directory is no longer misattributed to its neighbor.
- **Codex and ezio token logs are counted alongside Claude.** Usage analytics ingest Claude, Codex, and ezio session logs, with blended per-provider pricing so a cost estimate is always shown.

### Changed

- **The review pane's right-hand queue panel is replaced by a slim comment minimap.** Open review comments now appear as a vertical strip of dots with a progress fill, clustering, and a flyout for each comment, reclaiming horizontal space for the diff. A rail "All open comments" overview collects the open-comments controls, the review chip becomes a comment-count label, and a Commands chip button plus a sidebar shortcuts-help button make the review actions discoverable.
- **The changes and commit lists show what you have already reviewed.** Reviewed files are marked and review-progress counts are shown, backed by a persisted reviewed-files record, with mark-viewed and toggle-overview available as both keyboard shortcuts and palette commands.

### Fixed

- **A failed settings write no longer crashes the app.** Errors while persisting settings (for example, the usage chip's selected range) are now caught and logged instead of surfacing as an unhandled promise rejection.

## [0.11.0] – 2026-06-27

### Added

- **A command palette, opened with Cmd+Shift+K.** Type to fuzzy-match commands by subsequence and run them from the keyboard: global app actions, cycling between worktrees, workspaces, and terminals, and jumping straight to review comments. The active row scrolls into view as you navigate with the arrow keys, and commands that would be no-ops in the current context (for example, terminal actions when no terminal is focused) are hidden rather than shown disabled.
- **ai-14all now detects, brands, and launches Cursor and Antigravity sessions.** Alongside Claude Code and Codex, Cursor and Antigravity agents are recognized in the UI with their own branding and can be discovered and launched directly — they are never whisper-mounted. A rapid second mount is deferred and auto-mounts within the two-agent cap, so launching two agents in quick succession no longer races.
- **Keyboard navigation for the terminal layout selector.** The layout picker now responds to the arrow keys — moving between tiles by their on-screen position — with Enter applying the focused layout. You can open the picker from the command palette and choose a layout without reaching for the mouse.
- **A redesigned command-preset manager.** Each preset now shows its label and command on separate lines, with the command styled as a codeblock, and its edit, delete, and launch actions are icon buttons with tooltips. A new per-preset launch target chooses whether the preset opens in a pinned terminal or in a throwaway shell. The seeded default presets are trimmed to the "yolo" claude and codex variants, since the plain launches are already a click away in quick launch.
- **The throwaway shell is now resizable.** Drag any edge or corner of the floating throwaway shell to resize it, clamped to at most 75% of the app's width and 80% of its height so it never swallows the window. Double-clicking its header resets both size and position back to the default.

### Changed

- **Plugin Configure and Install actions run in a floating throwaway shell.** Rather than taking over a pane in the terminal grid, configuring or installing a plugin (ai-whisper, ai-cortex, agent integrations) now runs in a floating throwaway shell, leaving your grid layout untouched.
- **The expanded throwaway shell minimizes on Esc or a click outside it.** Pressing Escape or clicking anywhere outside the expanded shell collapses it back to its pill, matching how the rest of the app's transient surfaces dismiss.

## [0.10.1] – 2026-06-24

### Added

- **The "Install agent integration" dialog now supports ezio.** Alongside Claude Code and Codex, you can install ai-14all's review skill and register its MCP server for ezio in one step. ezio's MCP host speaks stdio while ai-14all's server speaks HTTP, so the integration registers a small `mcp-remote` bridge in ezio's `mcp.json` — merged in next to any servers you already have, never replacing them — and writes the bundled skills into ezio's skills directory. Nothing changes if you don't use ezio.
- **A "Configure" button on the ai-whisper plugin card.** Configuring ai-whisper installs the bundled agent skills its workflows rely on in one click, matching the one-click Configure already offered for ai-cortex. Re-running it is safe — it refreshes the installed skills in place.
- **The Plugins panel now warns when ai-whisper's LLM evaluator isn't configured.** ai-whisper's review workflows refuse to start without a configured evaluator, so the panel surfaces a clear heads-up — distinguishing a missing API key from an invalid config — instead of letting you discover the problem only when a workflow fails to start.

## [0.9.3] – 2026-06-19

### Fixed

- **Terminal panes no longer go blank when you switch sessions within a workspace.** Selecting a different session re-rendered the panel with that session's panes, so the leaving session's terminals were torn down and the returning ones mounted empty — and because terminal output is a live stream with no replay, a remounted pane stayed blank until new output happened to arrive. ai-14all now keeps a per-session buffer of recent terminal output and replays it the moment a pane remounts, so switching back to a session shows its content immediately.
- **The ai-whisper workflow lens now refreshes the moment a worktree is loaded.** An active collab in a freshly-loaded worktree could be missing from the sidebar lens until the next poll, because the lens only re-read its state on a timer. The lens now re-reads as soon as the set of known worktrees changes, so a loaded worktree's workflow appears right away.

## [0.9.2] – 2026-06-15

### Added

- **ai-cortex ecosystem plugin: substrate memory for your agents, plus code navigation inside ai-14all.** A second opt-in driver (after ai-whisper) wires ai-cortex as a peer: it gives your agents a memory layer they recall from and record to across sessions, and its index unlocks code navigation in ai-14all's viewers — go-to-definition, find-references, and symbol search — as a power feature gated on enabling the plugin. A "Configure ai-cortex" shortcut registers the MCP server for your installed agent CLIs (claude, codex) and installs ai-cortex's capture hooks and memory prompt guide. Nothing changes for users who don't opt in.
- **A "Read more on GitHub" link on each plugin card.** Every ecosystem plugin (ai-whisper, ai-cortex) now links to its project repository, so you can learn what a plugin does — including before installing it. The link opens in your default browser.

### Fixed

- **Links in rendered content now open in your default browser instead of hijacking the app.** Clicking a link in the Markdown preview or a code file used to navigate the app window itself to that page, leaving you stuck on a web page with no way back. All web links (and `mailto:`) now open externally and the app shell can no longer be replaced.
- **`Cmd+P` (Open Files) now works while the terminal pane is focused.** The terminal parks focus in a hidden text input that was swallowing the shortcut; it now fires from the terminal just like `Cmd+J`. No terminal keybinding is affected — the terminal binds no `Cmd+P`.
- **Agent CLIs installed in `~/.local/bin` are now detected.** ai-14all probes binaries with an interactive login shell, so a tool whose `PATH` entry lives in `.zshrc` (for example the Claude native installer's `~/.local/bin`) is found — previously only login-file locations such as Homebrew's were. A well-known-path fallback (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) covers anything the shell probe misses.

## [0.9.1] – 2026-06-14

### Fixed

- **Plugins panel no longer mislabels an installed ai-whisper as "not installed" when ai-14all is launched from Finder/Dock.** Such launches inherit only the bare macOS GUI PATH (without `/opt/homebrew/bin`), so the probe (`whisper env --json`) could not find the `node` interpreter its shebang needs and failed — leaving an Install button that reinstalling could never clear. ai-14all now repairs its PATH from a login shell at startup (packaged macOS builds) before probing. As a safety net, a tool whose binary resolves but cannot be probed is now reported as "degraded" with a Re-probe action rather than "not installed", so a present-but-unusable peer never shows a misleading Install button.

## [0.9.0] – 2026-06-14

### Added

- **Ecosystem plug-in framework: opt-in drivers for peer apps.** A static in-process driver registry wires peer tools into ai-14all without affecting any user who has not opted in. The first driver targets ai-whisper and surfaces a live workflow lens in the sidebar (pause/resume/cancel + tell-agent actions with an audit log). Configuration lives at `userData/config.toml`; probing is cached via a single capability-probe service; peer state is read-only under provisional read contracts; commands route through the peer's own CLI with JSONL audit; renderer surfaces use typed IPC. A Plugins panel (probe / enable / guided install) makes the feature discoverable. Without ai-whisper installed and enabled, nothing changes.
- **Agent launchers in the terminal-chrome header.** A relocated header hosts per-agent launch chips (Claude, Codex, Ezio) in per-provider colors. With ai-whisper healthy, a chip mounts the agent into a collab (an aggregate status pill steps 0 → 1 agent → ready for workflows); otherwise it spawns the agent plainly. A shared pending-mount guard prevents a rapid second click — in the header or an empty slot — from creating a second concurrent collab.
- **Launch agents directly into an empty terminal slot.** Each empty slot offers the agent chips (primary) plus a quieter start-a-shell action, landing the chosen agent in that specific slot.
- **Ezio is a first-class agent.** Detected via `ezio doctor`, surfaced as a launch chip and, in the sidebar, as a magenta provider badge — recognizing both `ezio` and the `ai-ezio` alias.
- **Sidebar workflow lens styled as a mini inspector.** The lens reads as a compact card set apart from the shells: a "Last workflow:" caption + short type label (SDD/Ralph/Bugfix), the artifact, the current phase and iteration, and a semantically-colored status (running / done / halted / escalated / paused).

### Changed

- **Replaced the Start-collab button with the always-available agent launchers** and an aggregate collab status pill; the agent chip bar and the terminal shells now share one bordered terminal frame so they read as a single region.
- **Fresh worktrees skip the auto default shell when an agent CLI is detected**, opening to an empty slot the user fills intentionally (an agent, or a plain shell) rather than a redundant default shell the first agent spawn would push aside.
- **Relicensed from MIT to FSL-1.1-ALv2** with a contributor CLA.

### Build

- **`predev` / `pretest` hooks rebuild `better-sqlite3` for the right ABI** — Electron for `pnpm dev`, host Node for `pnpm test` — so neither workflow leaves the native module in the other's ABI (which silently broke the whisper lens by making every store read fail).
- **Deterministic agent-CLI detection under E2E.** The probe ignores the host PATH and honors an explicit opt-in, so terminal tests no longer depend on which agent CLIs are installed on the runner.

## [0.8.1] – 2026-06-08

### Build

- **Restored the full dependency closure in `app.asar`.** Bumped `electron-builder` to 26.15.2 so the packaged `app.asar` again contains its complete dependency closure.
- **`afterPack` asar-closure guard.** The build now aborts if the packaged `app.asar` is missing part of its dependency closure, catching incomplete-bundle regressions at package time.
- **Force `electron-rebuild` of `better-sqlite3` in the release pre-flight**, because the E2E posttest leaves the native module at the host ABI and electron-builder otherwise skips the rebuild.

## [0.8.0] – 2026-06-08

### Added

- **Code navigation in the Files pane (Cmd+T symbol search + go-to-definition / peek).** The Review overlay now hosts a `FilesPane` with an inline Files / Symbols toggle. `Cmd+T` focuses a fuzzy symbol search (two-line virtualized result rows with match highlighting) that navigates to a symbol's precise line and column. In the Monaco editor, go-to-definition jumps to the best-ranked definition, and peek resolves definitions across files via on-demand `file://` models (LRU-cached, disposed on reindex / worktree switch). Built on an ai-cortex SQLite index (cortex v3.1 schema, version-gated) ingested into a per-worktree mirror and kept fresh by a file watcher.
- **Graceful disable when the worktree has no cortex index.** Symbol-search IPC is skipped and the pane surfaces a disabled state (with a push event) when the worktree has no ai-cortex index or the ai-cortex CLI isn't installed, rather than erroring.

### Changed

- **`Cmd+T` rewired to the Files-pane Symbols mode**, replacing the standalone `SymbolPalette` modal (now removed along with its test). Terminal auto-focus is suppressed while the review overlay is open so `Cmd+T` reliably focuses the symbol search. Monaco's built-in TS/JS definition + reference providers are disabled in favor of the cortex-backed providers, and the read-only viewer's TS semantic diagnostics are silenced.

### Fixed

- **Monaco peek / model-resolution crashes.** Suppressed the "Model not found" peek crash, made `cortex://` URIs survive Monaco URI normalization, normalized `..` traversal in `fromFileUri` before the inside-worktree check, and silenced benign Monaco cancellation console noise.

### Build

- **Release CI bumped to Node 24** to match Electron 41's bundled Node (24.x) and to provide a stable `node:sqlite` — the cortex fixture helper imports `DatabaseSync`, which is experimental/flagged on Node 22 and broke Vite's externalize.
- **Native deps compiled from source against Electron's headers** (`buildDependenciesFromSource`), because under Node 24 electron-builder's prebuilt-based rebuild fetched a host-ABI `better-sqlite3` (137) instead of Electron's (145), which the `afterPack` ABI check rejected. `afterPack` now asserts the `better-sqlite3` ABI matches the bundled Electron.
- **CI repairs for Node 24 / Electron 41 packaging:** re-extract the Electron app with `ditto` (extract-zip dropped Frameworks), repair `electron`'s `path.txt` after install, force an `electron-rebuild` of `better-sqlite3` before packaging, and alias `electron` to a stub in unit tests so they don't depend on the installed binary.
- Added `better-sqlite3` and `chokidar` dependencies (upgraded `better-sqlite3` to 12.10.0 for Electron 41 V8 compatibility).

## [0.7.2] – 2026-05-28

### Added

- **Files-mode inline editing.** The Files review mode now edits files in place via a new `InlineEditor` + `EditorDirtyBar`, replacing the old editor modal. Clicking a file in the tree runs a dirty-gate so unsaved edits aren't silently lost; the gate also covers `Cmd+P`, worktree switches, cross-workspace navigation, and the workspace cycle, backed by a main-process dirty map and a renderer close handshake.
- **Show-ignored toggle in the file tree.** `WorktreeTree` gained a toggle (off by default) that lists git-ignored files as dimmed rows. File listing accepts an `includeIgnored` flag and shares an `IGNORED_DENYLIST` with segment-equality matching.

### Changed

- **Review chrome UX polish.** Chrome parity across modes, an in-pane file preview, and smaller controls.

### Fixed

- **Codex per-file context persists across usage-worker restarts.** The Codex per-file context (cwd) is now persisted so a worker restart keeps the right working directory.

### Performance

- **Commit diffs are fetched lazily per file** on expand instead of all up front.

### Removed

- **`EditorModal` and `FileViewer`** (and their dead `App` plumbing), superseded by the Files-mode inline editor.

## [0.7.3] – 2026-06-04

### Added

- **"Creating session…" progress indicator.** Creating a worktree runs several Git commands and can take a few seconds. The New session dialog now shows a pulsing indicator while it works (buttons disabled, dialog stays open) instead of looking frozen. Respects `prefers-reduced-motion`.
- **Actionable hint when a repository has no default branch.** If `origin/HEAD` isn't set, the New session dialog shows a calm explanation with the one-line fix (`git remote set-head origin -a`) instead of a raw error banner.

### Changed

- **Sidebar workspaces are sorted.** Loaded workspaces are listed first, then unloaded ones, each group ordered alphabetically (case-insensitive) — no more interleaving of loaded and unloaded entries.
- **Wider note pane.** The note pane is 140px wider for more comfortable reading and editing.

### Fixed

- **Token telemetry now counts every tracked workspace, not just the active one.** The usage worker rebuilt an empty aggregator each launch but resumed transcripts at their persisted byte offset, so only workspaces with new activity in the current session appeared under "all tracked" (and weekly totals reset on every restart). On launch it now re-reads transcripts modified within the rolling week, rebuilding the full week for every tracked worktree.
- **New worktrees branch from the repository's actual default branch.** Creation was hard-coded to `origin/master` and failed in repos whose default branch is `main` (or that lack `origin/master`). It now resolves the default from `origin/HEAD`, and fails with an actionable message when that isn't set.
- **Session titles entered at creation are no longer dropped.** The title was applied before the session existed (a no-op); it's now applied after the session is created.
- **No more restore-state write crash under rapid workspace switching.** Concurrent state writes shared a single temp file, causing intermittent `ENOENT … rename … workspace-state.json.ai-14all.tmp` errors; each write now uses a unique temp file and writes are serialized.

## [0.7.1] – 2026-05-27

### Added

- **Background auto-update.** Replaces the notify-only update banner with a full `electron-updater` flow: a newer stable release downloads in the background and the app prompts **Restart now / Later** (Later installs on the next quit). Stable channel only — beta builds stay manual. Update errors are logged and stay silent to the user.

### Changed

- **Signed & notarized macOS builds.** Both the `.app` and the `.dmg` are now signed with an Apple Developer ID and notarized, with the hardened runtime enabled — so the app opens normally without the right-click / `xattr` Gatekeeper workaround. node-pty terminals are verified working under the hardened runtime.

### Build

- Release CI signs, notarizes, and staples the app **and** the DMG, gates the publish on `codesign --verify` + `spctl --assess` of both artifacts, and uploads the native `latest-mac.yml` to the GitHub release so `electron-updater` can read it. Local signed builds via `pnpm package:mac:signed`; the process is documented in [`docs/signing-runbook.md`](./docs/signing-runbook.md).

## [0.7.0] – 2026-05-27

### Added

- **Agent token telemetry for Claude and Codex.** A gated background process reads the providers' local session logs (`~/.claude`, `~/.codex`) and surfaces live per-agent token usage in the app. Configurable 5-hour and weekly budgets, weekly reset day/hour, an include-untracked toggle, and an enable/disable switch. Enabled by default.

## [0.6.1] – 2026-05-26

### Fixed

- **Terminals no longer go blank after switching workspaces.** Switching to another workspace and back left the agent/shell terminals empty (the `xterm-accessibility` tree had no text), recoverable only by toggling the layout. The active workspace's terminal panel was unmounted on every switch, disposing the xterm instance and its PTY output subscription with no buffer or replay — so the remounted pane was blank and any output produced while the workspace was inactive was lost. Every hydrated workspace now keeps its terminal panel mounted (hidden via CSS), preserving scrollback and the live output subscription across switches; only the active workspace's panel is visible.
- **Adding a shell no longer kills a later shell.** With a multi-shell layout, closing a shell that wasn't the last one and then adding a new shell (top Add button, `⌘T`, or the in-grid "start a shell" CTA) overwrote a following shell, orphaning its running process. The slot model was compacted before the new shell was placed, shifting a later shell into the target slot. New shells now fill the empty slot in place; compaction is reserved for genuinely growing into a larger layout.
- **Sidebar session card shell rows keep a stable order.** Rows were sorted by status and recency, so two agents changing state at once made the summary list shuffle position. Rows now stay in creation order while the card's overall status still reflects the most urgent shell.

### Changed

- **Sidebar session card summary text is one consistent size.** Shell labels, the agent provider badge, and the summary line are unified to match the card task line instead of three different sizes.

## [0.6.0] – 2026-05-25

### Added

- **Terminal layout presets (slot-based terminal chrome).** Replaces the legacy single/split terminal model with a slot grid driven by a 26-layout catalog (up to 6 shells). A layout selector dialog (`⌘⇧L`) picks the arrangement; empty slots show a "start a shell" CTA; adding when all slots are full auto-promotes to the next layout bucket; a per-slot "promote to master" action swaps a child shell into the master slot. Layout and slot assignments live on the session and persist across restarts.
- **Terminal actions in the session chipbar.** The standalone terminal toolbar row is gone — add-shell (`＋`), layout (`▦`), and presets (`⚙ ▾`) are now icon+text chips in the session chipbar, grouped to the right of Files/Note by a divider. Files/Note gained leading icons for a consistent row. The terminal grid reclaims the freed vertical height.
- **Per-slot refit action (`⤓`).** A header button that re-fits the terminal to its container, notifies the PTY of the new size, and scrolls to the bottom — a manual recovery for the occasional "shell text vanished" state that previously needed a layout switch.
- **Warm theme + a theme selector.** A new **Workspace → Theme** menu (System / Light / Dark / Warm). Warm is a dark espresso/umber palette with ivory text, a terracotta accent, and a cool sidebar border to set the sidebar apart from the warm main chrome.
- **Theme-aware terminals.** xterm cells now follow the active app palette (light/dark/warm) with a tuned ANSI color set, applied live on theme change without recreating the terminal. The terminal background sits a step darker than the surrounding chrome so the terminal reads as a distinct surface.
- **Density-aware terminal font.** Terminal text shrinks 1px per two layout slots (1–2 slots: 12px, 3–4: 11px, 5–6: 10px), applied live so denser layouts fit more rows/cols.
- **Clickable review chips.** The "changed files" and "open comments" chips now navigate the review overlay — opening Files mode with the first changed file selected, or jumping to, revealing, and focusing the first open comment.
- **`Cmd+P` / `Cmd+J` work inside the terminal pane** (previously swallowed by the focused xterm).
- **Esc closes the review overlay.** Pressing Escape while interacting with the review overlay collapses it (like the Note drawer). Scoped to keypresses originating within the overlay, so dismissing a context menu, closing a nested editor modal, or working in the terminal/sidebar doesn't close it.

### Changed

- **Terminal slot header restyled** into a clear title bar: brighter background, stronger top/bottom borders, primary-color label, and hover/focus-visible affordance on the `↑`/`↻`/`✕` icon buttons. The status badge dot moved to the left; action buttons sit on the right.
- **Stacked terminals lose the inter-row gap** — the header's top border is the separator (suppressed on the top-row slot); side-by-side terminals keep their column divider.
- **`⌘⇧L`** replaces the old split toggle; the legacy single/split terminal model and its reducer paths were removed.
- **Shell-spawn failures now surface a toast** via an imperative toast bridge.
- **Wider two-column shortcuts help dialog.**

### Fixed

- **Terminal slot grid now fills the full pane height.** A leftover `auto` grid row left the grid sized to content with dead space below; collapsed to a single `1fr` track.
- **Slot status badge dot now reflects real attention states** (`activity` → warning, `actionRequired` → danger). The prior rule targeted a `needsAttention` value that the state model never emits, so the attention color never fired.

## [0.5.1] – 2026-05-19

### Fixed

- **Sidebar card no longer shows a stale "cooking" state for an idle agent.** Two defects let the worktree card stay orange/active after an agent had gone idle:
  - The terminal classifier treated the persistent agent-CLI mode footer (the `… (shift+tab to cycle)` line, e.g. "bypass permissions on") as ordinary `active` output. Because the TUI repaints that footer continuously, the process was pinned to `activity` forever. Footer-only redraws now produce no attention signal.
  - An accepted non-`failed` MCP `report_session_status` push now supersedes **any** stale terminal-classifier reason (`waiting`/`active`/`ready`/`failed`), not just `failed`. The agent's own self-report is authoritative; a real non-zero process exit (`lifecycle` failed) is still preserved. This generalizes the v0.5.0 stale-`failed` clear and makes the self-report a reliable backstop.

## [0.5.0] – 2026-05-19

### Added

- **Agent task recall on the session card.** The sidebar session card now shows the high-level task each agent was given, so fanning out across sessions (assign A, switch to B, return to A) no longer loses track of what each agent is doing.
- **Per-process provider badge.** Each process shows a `[claude]` / `[codex]` badge with a color distinction (Claude orange-ish, codex blue-ish). Provider is detected from the command token (sticky; never downgrades).
- **`report_session_status` `task` field.** The MCP tool gained an optional `task` field (≤200 chars) so agents report their mission, not just transient state.
- **Bundled `ai-14all-session-status` skill.** An always-on skill installed to both Claude and codex via the multi-skill installer, instructing agents to report status/task transitions.
- **Opt-in agent-attention diagnostics.** `AI14ALL_AGENT_ATTENTION_LOG=full|sampled|off` env var (off by default) writes JSONL to the Electron logs dir, with local-date daily rotation, 7-day prune, and a ~70 MB total disk budget. An in-app banner shows when full-mode capture is active.
- **`pnpm diag:attention` CLI** to inspect the diagnostic log (filters: `--type` / `--state` / `--worktree` / `--provider` / `--days`).

### Fixed

- **Session attention card no longer lies.** An MCP non-`failed` status push now clears a stale terminal-classifier `failed` state — fixing the core bug where the card showed `failed` after an agent (e.g. codex) had actually completed a review successfully.
- **Resolution emitter hardened against React StrictMode** double-invocation (module-scoped prev-snapshot store; first-appearance resolutions no longer double-emit in dev/E2E).

## [0.4.0] – 2026-05-15

### Added

- **Inline review threads.** Comments render directly in the Monaco diff as view-zone widgets anchored to lines. Authoring, editing, addressed/reopen, delete, status chip, relative timestamp — all inline. Threads survive scroll, switch correctly when the active file changes, and unmount safely (`queueMicrotask`-deferred `root.unmount` avoids the React 18 synchronous-unmount race).
- **Review queue panel.** Replaces the prior comment sidebar. Per-row jump, Address ✓, Delete ×; header carries "Hide addressed" toggle and a "Clear addressed" danger button. Counts cover the whole worktree.
- **Chipbar + on-demand overlay.** Replaces the bottom collapsible review drawer. The new `ReviewChipBar` is an always-visible slim status row at the bottom of the main column (mode, dirty/clean status, comment counts, refresh, "⬆ Review" launch). The full review surface opens as a `ReviewExpandedPortal` overlay — same as the prior expand-mode portal, now the only review entry point. The slim chipbar reclaims the vertical space the partial drawer used to waste.
- **`Cmd+J` / `Ctrl+J`** unified shortcut to toggle the review overlay. Replaces the prior `Cmd+J` (drawer toggle) and `Cmd+Shift+J` (expand) pair.
- **`Cmd+.` / `Cmd+,`** to jump to next/previous file within the current Changes list or commit's file stack. Cycles with wrap-around. Hunk navigation stays on `Cmd+Shift+.` / `Cmd+Shift+,`.
- **Comment selection pill.** Selecting text in the diff editor surfaces a 24×24 ⊕ widget — click to start an inline comment scoped to the selection.
- **Gutter "+" affordance.** Single-line add via gutter glyph on hover.
- **Inline keyboard flow.** `Meta+Shift+A` opens a draft thread at the caret; `Enter` submits, `Shift+Enter` newline.
- **Terminal auto-focus.** Clicking a terminal tab or navigating via shortcut now focuses the underlying xterm immediately, no extra click needed.
- **Toast utility.** Non-blocking error toasts for review-edit/save/delete failures.
- **Review comment update + bulk-remove-addressed.** New service operations, IPC handlers, preload bindings, and renderer hooks. "Clear addressed" wipes addressed comments for the current worktree in one shot.

### Changed

- **Diff editor sizing in commit review** now auto-syncs to Monaco's `getContentHeight()` via `onDidContentSizeChange` on both modified and original sides. Previously a static `lines × 20 + 32` estimate, which overshoots Monaco's actual ~16-18px line height and leaves several hundred px of blank space below long files.
- **Queue-jump now scrolls the diff stack.** `revealLineInCenter` only scrolls within Monaco's internal scroll, which is a no-op for the stacked-diff layout (each editor sized to fit all content; outer container scrolls). The helper now also walks to the nearest scrollable ancestor and centers the line in it.
- **Terminal scrollback raised** from 2000 to 10000 lines.
- **Drawer-era CSS classes renamed** to `shell-review-expanded-portal__*` to match the surface they actually style.

### Fixed

- **First-file-in-first-commit black-render race.** Inline thread host was positioned at `top: spacerTop − scrollTop`, double-subtracting (Monaco's `onDomNodeTop` returns viewport-relative coords already). Most files had `scrollTop === 0` so the bug was invisible; the first editor in `CommitDiffStack` occasionally has non-zero internal scrollTop and the host landed at `top: -15000+px`, clipped by overflow-guard. Dropped the subtraction; also removed the now-redundant `onDidScrollChange` listener (`onDomNodeTop` fires on every scroll with the latest viewport-relative top).
- **Stale draft zone** when the comment anchor changes between lines: the draft now reinitializes the view zone on `endLine` change instead of reusing the old one.
- **Edit-save failure handling.** The inline edit flow now reports save failures via toast and keeps the editor open so users can retry without losing their text.
- **Review overlay no longer leaks across worktree/workspace switches.** New effect keyed on `activeWorkspaceId + activeWorktree?.id` resets `reviewOpen`.
- **Keyboard ArrowLeft/Right tab navigation in the terminal tablist regressed** during the auto-focus rework — `onValueChange` was dropped from `Tabs.Root` to give onClick exclusive control, but Radix's automatic activation mode also routes ArrowLeft/Right through `onValueChange`. Restored the handler and narrowed onClick to fire only when re-activating the already-active tab.
- **xterm "Cannot read properties of undefined (reading 'dimensions')"** at startup now suppresses the error via the renderer error boundary across both the `_innerRefresh` and `syncScrollArea` code paths.

### Removed

- **Bottom review drawer** and its associated state (`reviewDrawerOpen` from `WorktreeSession`, `reviewPanelHeight` from `usePaneResizers`, the `useReviewDrawerAutoExpand` hook, `ReviewDrawer` + `ReviewDrawerSection` components, the drawer resize handle, and the `session/setReviewDrawerOpen` action).
- **`Cmd+Shift+J` "expand review"** shortcut (folded into the unified `Cmd+J`).
- **`ReviewCommentSidebar` + `ReviewCommentCard`** (replaced by inline threads + queue panel).
- **`reviewDrawerOpen` from persisted snapshots.** Schema dropped the field; Zod silently strips it from legacy snapshots written by prior versions (regression-tested).

## [0.3.0] – 2026-05-01

### Added

- **Session attention v2.** The sidebar now surfaces a multi-source view of what each shell needs from you — replacing the single legacy attention dot. Signals are merged, ranked, and shown per-process and rolled up to the worktree row.
  - **Agent process detection** — labels and command lines matching known agent CLIs (`claude`, `codex`, etc.) are flagged as agent processes, sticky once detected so subsequent CLI title overwrites don't drop the flag.
  - **Terminal output classification** — ad-hoc shell output is classified into `waiting` / `ready` / `failed` / `active` based on prompt patterns and lifecycle markers; reasons attach to the process row with a one-line context.
  - **MCP `report_session_status` tool** — agents running inside ai-14all can push lifecycle directly: `active`, `waiting`, `ready`, `failed`, with a short summary and optional next-action.
  - **MCP server-level `instructions`** — the `ai-14all` MCP server now ships a server-level orientation block covering all five tools (reviews, session note, session status) and the lifecycle protocol, so agents know how and when to use the surface.
  - **Stale detection** — running processes with no activity past the stale threshold get a "quiet for Ns" indicator.
  - **Per-row "Clear failed" button** — failed lifecycle reasons stick until you dismiss them; a button on the affected row clears the reason in place.
  - **Session-level MCP overlay** — MCP-reported session status is shown alongside per-process state on the worktree row.
  - **Cleared on view + on snapshot restore** — opening a row clears its agent attention; restoring from a persisted workspace starts clean rather than replaying stale reasons.

- **Terminal find (Cmd+F).** In-pane find toolbar in xterm panes — query, prev/next, match-case, "n of m" counter, decorations on matches. `Enter` advances, `Shift+Enter` goes back, `Esc` closes and returns focus to the terminal. Mirrors Terminal.app / iTerm.

- **Diff hunk navigation (Cmd+Shift+. / Cmd+Shift+,).** Jump to the next or previous change in the current file from the review surface. Works in both the file diff (`changes` mode) and the multi-file commit stack (`commits` mode), wraps within the file, and scrolls the outer container so the target hunk is centered on screen.

- **Startup splash.** A small "Initializing, ready soon" message with a gradient progress bar replaces the empty viewport during initial bundle parse. Theme-aware via `prefers-color-scheme`. Hides automatically when React's first render commits.

- **Sidebar card frame.** Worktree rows are wrapped in a card-shaped row container with a gradient divider between workspace groups. Attention attributes mirror onto the card so the entire row reads as one click target while the inner button still owns keyboard activation.

### Changed

- **Terminal scrollback raised** from 1000 to 2000 lines, so the new find feature has more history to search.
- **xterm lifecycle is now tied to `session.id` only.** Process-state transitions (running ↔ idle ↔ exited) no longer dispose and rebuild the xterm instance for that session — output buffer is preserved across exits.
- **Sidebar rename input** restyled to match the rest of the app (panel-bg, accent focus border, tighter padding for the row).

### Fixed

- **Diff editor blank in commit review.** The cleanup that detaches the Monaco diff model on unmount lived in a `useEffect` whose deps included an inline parent callback, so it fired on every parent re-render and detached the model from a still-mounted editor. The cleanup now runs only on real unmount.
- **Monaco "TextModel disposed before DiffEditorWidget model got reset"** in `DiffViewer` and `CommitDiffStack` — diff editors now null their models on unmount before `@monaco-editor/react` disposes them.
- **xterm "Cannot read properties of undefined (reading 'dimensions')" at app startup.** Suppressed the specific known error at the renderer error boundary; narrowed the surface area by lazy-loading the search addon and scoping `allowProposedApi` to first use.
- **xterm renderer recreated on process exit.** The lifecycle now keys only on `session.id`; output is preserved across exits.
- **Diff hunk navigation didn't actually scroll into view** in multi-file commit reviews. `revealLineInCenter` only scrolls within the editor; the helper now also walks up to the nearest scrolling ancestor and centers the target line in it.
- **Sidebar rename input cleared mid-typing.** The seeding effect re-ran on every `workspaces` update, wiping the draft. It now seeds once per `pendingRename` request.

### Notes

- Two e2e tests were updated for the sidebar refactor and the `markProcessViewed` view-reset behavior; one (`Clear failed button dismisses failed reason in sidebar`) is temporarily skipped pending shell-isolation rework — the affordance is straightforward to smoke-test manually.

## [0.2.0] – 2026-04-30

### Added

- **File payload caps and binary detection.** `readDiff`, `readCommitDetail`, and the file viewer now share size limits and a binary-detection helper, returning structured too-large/binary/not-found markers instead of raw blobs.
- **`GitCommandRunner`.** All `GitService` git invocations now run through a single runner with timeout, `maxBuffer`, and cancellation support.
- **Workspace persistence coordinator.** Persisted workspace state is written through a coordinator with debounced writes, atomic temp + rename, and an explicit flush on quit.
- **Terminal output batching.** PTY output is aggregated on a 16ms window with a hard cap before IPC dispatch, and the renderer coalesces xterm writes via `requestAnimationFrame`.
- **Diagnostics terminal-output sampling.** Dev mode samples `terminal-output` events at 1/50 by default to keep the shell-event log usable on noisy sessions.
- **Performance test gate.** A new perf suite runs file/git operations against a 2k-file fixture repo with thresholds.

### Changed

- **IPC contract migration.** All git and files IPC commands (`readDiff`, `readSummary`, `readCommitHistory`, `readCommitDetail`, `getRemoteStatus`, `listChanges`, `discardChange`, `pushBranch`, `files:list`, `files:listScoped`, `files:read`) now take `workspaceId + worktreeId` instead of paths.
- **Layered import lint.** ESLint forbids `src/` imports from `shared/`, `services/`, and `electron/` to keep the renderer/main boundary clean.
- **`App.tsx` decomposition.** Extracted ~25 hooks (workspace lifecycle, worktree selection/actions, git/process actions, loaders for diff/summary/commit-history/commit-detail/remote-status, listeners, shortcuts, persistence, etc.) and 8 components (`DialogStack`, `TerminalPanel`, `ReviewArea`, `ReviewDrawerSection`, `SidebarPanel`, `MainColumnChrome`, `RestoreBanner`, `WorktreeList`).
- **Feature folder layout.** `workspace`, `viewer`, `review`, `terminals`, and `git-feature` split into `components/`, `hooks/`, and `logic/` subfolders.
- **Kebab-case file names.** Renamed remaining camelCase TS files (`useTheme`, `useTerminalSession`, `useAgentInstallStatus`, `useReviewComments`, `openExternal`, `updateNotifier`, `rewriteManifest`) to kebab-case.
- **Privileged IPC trust boundary.** Documented in `AGENTS.md`.

### Fixed

- Bundled review skill resolves via the canonical assets path with fallbacks for packaged and dev runs.
- Workspace persistence in IPC bypasses the coordinator to preserve synchronous write semantics where required.

## [0.1.2] – 2026-04-28

### Added

- **MCP session note tools.** The ai-14all MCP server now exposes `read_session_note` and `append_session_note`, letting agents append timestamped markdown sections to the active worktree session note when explicitly requested.
- **Session note markdown preview.** The note sheet now has an Edit/Preview toggle that renders notes as GitHub-flavored markdown using the existing preview stack.

### Changed

- MCP server internals were generalized from review-only to ai-14all-wide tooling, with a renderer note bridge that waits for restored workspace state before accepting note calls.
- E2E release coverage now includes the note-sheet markdown preview flow.

### Fixed

- Session note bridge cleanup is idempotent across renderer reloads and bridge disposal.
- MCP note worktree resolution refreshes once before returning `no_worktree`, reducing stale resolver failures after workspace changes.
- Several E2E selectors were updated to match the shared dialog/input components, restoring the full E2E suite for release validation.

## [0.1.1] – 2026-04-28

### Added

- **Inline review comments.** Author, browse, and resolve comments directly on diffs in the review drawer. Comments persist per worktree, render gutter affordances and per-file/per-commit open-count badges in the Changes and Commits lists, and survive worktree rebasing.
- **Review MCP server.** A local MCP server exposes `list_pending_reviews` and `mark_review_addressed` so external agents can fetch and address review feedback. Port is probed, persisted, and liveness-checked.
- **Agent skill installer.** One-click install of the bundled `ai-14all-fix-review` skill into the Claude and Codex CLIs. Lives under Settings → Install agent skill, with a CLI-presence check.
- **Review pane expand mode.** Slide the review drawer up into a fixed portal overlay covering the editor area without resizing the terminal. Triggered by ⌘⇧J / Ctrl+Shift+J or the new ⬆/⬇ button in the drawer header. Drawer open/closed state and expand state are independent.
- **Comments sidebar toggle in header.** The 💬 button now lives in the drawer + portal header (next to Refresh and Expand) and lights up in the accent color when the comments sidebar is open.

### Changed

- Drawer/portal headers reorganized: `↻ Refresh → ⬆/⬇ Expand → 💬 Comments`.
- The expanded portal renders a full red outline matching the drawer's standard look.
- DiffViewer enables `glyphMargin` so review affordances render in the gutter.

### Fixed

- Keyboard shortcuts now fire correctly when focus is inside read-only Monaco editors and capture-phase listeners.
- `Cmd+Enter` UX in the Files overlay.
- Comment sidebar opens on glyph click when a file has no comments yet; resolved a Monaco disposal error.
- Portal animation race, transition timeout fallback, and resize tracking when the sidebar is resized while expanded.
- Preload no longer pulls in `zod` under `sandbox: true`.

## [0.1.0] – 2026-04-24

First stable release. Graduates the v0.1.0-beta.N line after the 2026-04 redesign landed.

### Added

- Sessions-first workflow: named sessions backed by Git worktrees, session title + worktree label + branch visible in the rail and the chip bar.
- Compact session chip bar replacing the expanded top band.
- Collapsible review drawer with Files, Changes, and Commits modes.
- Files overlay for fast keyboard-first file navigation.
- Note sheet for per-session notes.
- Shortcut help overlay driven by a single registry, with platform-specific bindings.
- Lightweight in-app editor for whitelisted file types.
- Notify-only update check: banner appears when a newer version is published; Download opens the browser.

### Known issues

See `KNOWN-ISSUES.md`.
