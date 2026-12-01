# Terminal remount fidelity — restore panes from the main-process mirror

**Date:** 2026-12-01 · **Status:** design, pre-implementation
**Replaces:** the renderer replay buffer (`src/features/terminals/logic/replay-buffer.ts`, commit `db78903`)
**Related:** `docs/bugreports/bug-terminal-empty-on-workspace-switch.md`, memory `mem-2026-12-01-terminal-not-scrollable-after-remount-c146f7`

## 1. Goal

A terminal pane in ai-14all must behave like the same program opened in a real terminal (iTerm,
Terminal.app): what the user sees and can do in a pane must not depend on whether React happened to
unmount and remount it. In particular, **backward inspection of an agent conversation must keep
working** for the whole life of the session:

- for alt-screen TUIs (Codex): the mouse wheel reaches the app, which scrolls its own transcript;
- for inline TUIs and shells (Claude Code, zsh): xterm's native scrollback holds the full history.

**Acceptance invariant:** after any remount, the pane's terminal state is equivalent to the state of a
pane that was never unmounted. That covers active buffer (normal/alternate), both buffers' contents, scrollback,
cursor position and visibility, and every input-affecting mode.

## 2. Problem

Observed: the Codex pane in the blackroom workspace no longer scrolls with the mouse wheel.

Root cause (reproduced with `@xterm/headless`):

1. Codex 0.164 runs in alternate-screen mode by default (`codex --help`: `--no-alt-screen` "Runs the
   TUI in inline mode, preserving terminal scrollback history"). Captured startup output:
   `ESC[?2004h ESC[?1004h … ESC[?1049h … ESC[?1000h ESC[?1002h ESC[?1003h ESC[?1006h`. These are sent
   **once**, at startup. Wheel scrolling of the transcript depends on mouse tracking being active in the
   terminal so wheel events are delivered to Codex.
2. A pane remounts on an in-workspace session switch (and other paths: floating-shell popover, layout
   changes). The remounted pane is a fresh xterm repopulated from `replay-buffer.ts`, which keeps only
   the last `REPLAY_LIMIT` = 256 KiB of raw bytes.
3. Once a session has produced more than 256 KiB, the startup mode sequences have been trimmed away.
   The fresh xterm ends up in the **normal buffer with mouse tracking `none`**. Wheel events never reach
   Codex: xterm scrolls its own scrollback of stale redraw lines, or sends arrow keys if that scrollback
   is empty.

Simulation result (Codex startup + N redraw frames through `appendBoundedReplay`, replayed into a
fresh terminal):

| frames | replay contains `?1049h` | buffer    | mouse tracking |
|--------|--------------------------|-----------|----------------|
| 100    | yes                      | alternate | any            |
| 2000   | no                       | normal    | none           |

A raw-byte tail is fundamentally the wrong representation. Terminal state is the cumulative result of
the whole stream, and no bounded suffix reproduces it. Patching the tail with a mode prelude was
rejected: it is a second, partial terminal emulator that will drift from xterm's real state for every
mode it forgets.

## 3. Design

### 3.1 Source of truth: the existing main-process mirror

`TerminalService.create()` (`services/terminals/terminal-service.ts`) already builds a headless
`PtyMirror` (`services/pty-inspect/pty-mirror.ts`, `@xterm/headless` 6.0.0, `TERMINAL_SCROLLBACK_ROWS` =
10 000) for **every** spawned session. Every PTY byte goes into it (`mirror.write(data)` in `p.onData`,
before `batcher.push`), and so does every resize (`resize()` and `applyWatchResize()`). It was built for XBP
PTY inspect. This design gives it a second consumer: it becomes the authoritative terminal state that
renderer panes are restored from.

The renderer keeps **no** terminal-state copy of its own. `replay-buffer.ts` is deleted.

### 3.2 Snapshot = serialized mirror

Add `@xterm/addon-serialize` 0.14.0 to the mirror (loads into `@xterm/headless`). `serialize()` emits a
byte stream that rebuilds the terminal from blank: normal buffer with scrollback, then, if active,
`ESC[?1049h ESC[H` plus the alternate buffer, then modes.

Prototype: Codex startup + 2000 frames into a mirror → `serialize()` → fresh terminal gives
`buffer: alternate, mouse: any, bracketedPaste: true, sendFocus: true`, with normal-buffer history intact.

**Gap the addon does not cover** (verified in the 0.14.0 source, `_serializeModes`): it emits 1/66/2004/4/6/45/1004/7
and mouse tracking 9/1000/1002/1003, but **not**:

- mouse **encoding** (`?1005` / `?1006` SGR / `?1015`), which Codex sets to `?1006`. Without it, the restored
  pane would report the wheel in legacy X10 encoding, which breaks on wide or tall panes;
- cursor visibility (`?25l`).

`PtyMirror` closes the gap by observing DECSET/DECRST with
`term.parser.registerCsiHandler({ prefix: "?", final: "h" | "l" }, …)`. The handler records the last state of the
uncovered modes and returns `false`, so xterm still handles the sequence. The same observe-only pattern
is already used there for RIS/ED3. `PtyMirror.snapshot()` appends those modes to the addon output.
The observed-mode list is a closed, tested set. Adding a mode is a deliberate change with a test.

### 3.3 Exact stream alignment (no gap, no duplicate)

Each output event gets a per-session, monotonically increasing `seq`:

- `TerminalOutputEventSchema` (`shared/contracts/events.ts`) gains `seq: z.number().int()`. `seq`
  counts emitted batches per session, starting at 1.
- `TerminalService` keeps each session's `OutputBatcher` and `seq` counter in its session record
  (today the batcher is a local in `create()`), and stamps `seq` when the batcher flushes.

New command `terminals.getSnapshot(sessionId)` returns `{ data, seq, cols, rows }`, or `null` for an
unknown session. It takes an id, not a path, as `ipc.ts` trust-boundary rules require.

Main-process algorithm, **synchronous up to the marker** (no `await` in between):

1. `batcher.drain()`: flush pending bytes to the renderer. They get `seq = n`.
2. Capture `seq = n`. The mirror has now been fed exactly the bytes covered by seq ≤ n, because
   `mirror.write` runs before `batcher.push` for every chunk.
3. `mirror.write("", cb)`: an empty write queued behind all pending parses. Verified: its callback fires
   after every earlier write is parsed and before any later write is parsed.
4. In `cb`, synchronously `snapshot()` plus read `cols`/`rows`, then resolve.

Renderer algorithm (`TerminalPane` mount effect, replacing `getReplayOutput`):

1. Create the xterm and subscribe to `terminals.onOutput` **immediately**, buffering events instead of
   writing them.
2. Call `getSnapshot(session.id)`. On reply: `term.resize(cols, rows)`, write `data`, then flush the held
   events with `seq > snapshot.seq` in order, dropping the rest. Then switch to direct live writes (the existing
   rAF-coalesced path).
3. Then run the existing initial `fitAddon.fit()` and PTY resize, so the mirror and the real PTY reflow
   together to the pane's size, exactly as a resized real terminal would.
4. User keystrokes are forwarded from the start (`onData` is not gated). A keystroke typed before the
   snapshot lands is still sent to the PTY.

Because ordering is decided by `seq`, correctness does not depend on how Electron orders an
`invoke` reply relative to `webContents.send` events.

### 3.4 Viewport scroll position across remounts

A real terminal never forgets where the user scrolled. Keep a renderer-side
`Map<sessionId, viewportY | "bottom">` of UI state (not terminal state), written on unmount and applied after
the snapshot is written (clamped to `baseY`). This reuses the clamp logic of the existing
hide/show `savedScrollRef` effect. It only affects normal-buffer scrollback, since an alternate-screen app
owns its own scroll.

### 3.5 Exited sessions

Today: slotted panes lose output on exit (`clearReplayOutput` in `use-terminal-runtime` onExit/onError).
Floating shells keep it until dismissal (`use-floating-shell-actions` → `clearReplayOutput`).
`TerminalService` disposes the mirror on exit unless the XBP catalog adopted it.

New behavior, matching a real terminal that still shows the output after the program exits:

- On PTY exit, after `batcher.drain()`, `TerminalService` takes a final snapshot (same marker algorithm)
  and stores `{ data, seq, cols, rows }` in `exitedSnapshots`. Then it disposes or hands off the mirror
  as today. Adopted-mirror ownership by the catalog is unchanged.
- `getSnapshot` serves from `exitedSnapshots` when there is no live mirror.
- Freed by a new `terminals.releaseSnapshot(sessionId)`, called where the renderer calls
  `clearReplayOutput` today for floating shells, and when a slotted process is removed from its session.
  Not freed on exit. **This is a behavior change for slotted panes** (they keep their final output) and
  is called out as decision D1.

### 3.6 Code removed

- `src/features/terminals/logic/replay-buffer.ts` and `tests/unit/terminals/replay-buffer.test.ts`.
- `recordReplayOutput` / `clearReplayOutput` call sites in `src/app/hooks/use-terminal-runtime.ts` and
  `src/app/hooks/use-floating-shell-actions.ts`, plus their assertions in
  `tests/unit/app/use-terminal-runtime.test.tsx`, `tests/unit/terminals/use-terminal-runtime.test.ts`
  and `tests/unit/app/use-floating-shell-actions.test.ts`.

## 4. Decisions

- **D1 — exited slotted panes keep their final output** until the process is removed. This gives real-terminal
  parity. The alternative (keep today's clear-on-exit) contradicts the §1 invariant.
- **D2 — main-process mirror over a renderer-side fix.** The mirror already sees every byte and resize. A
  renderer mode-prelude patch was rejected (§2).
- **D3 — full 10k-row scrollback in the snapshot.** Measure the serialized size in tests (worst case
  10 000 rows × ~200 cols plus SGR). If it exceeds 8 MiB, cap `scrollback` in `serialize()` and record the cap
  here. The cap must never drop modes or the alternate buffer.

## 5. Risks

- **Version skew.** The mirror is xterm 6.0 (headless). The renderer is `xterm` 5.3. The snapshot is plain
  VT sequences, but a unit test must write a 6.0-produced snapshot into a 5.3 `Terminal` and assert
  buffer type, modes and text.
- **Reflow parity.** 6.0 and 5.3 reflow wrapped lines on resize. The mirror is resized with the PTY,
  and the renderer resizes to the snapshot geometry before writing. So each side reflows only its own
  subsequent resizes, which is the same model as today.
- **Phone watch.** While a phone owns the PTY, the mirror is at phone geometry, so the snapshot restores at that
  width. The R2 freeze path (`watchRef.current.frozenRef`) still diverts live bytes after the snapshot is written.
  Cover with a unit test.
- **Snapshot cost.** Runs on the main thread, once per mount. Measure serialization time at 10k rows. A
  burst of remounts (workspace switch with 6 panes) runs 6 serializations.
- **Exited-snapshot memory.** This is bounded by the number of exited-but-not-removed processes. That count is
  normally small, but the release paths need tests.

## 6. Task breakdown

Each task is test-first. A task touches at most 3 production files unless noted.

1. **Mirror snapshot.** Files: `pty-mirror.ts` and `package.json`. Add the serialize addon, the CSI `?h/?l` observer,
   `snapshot()` and `snapshotAtMarker(): Promise<string>`. Tests (extend `tests/unit/services/pty-inspect/pty-mirror.test.ts`):
   - Codex startup plus more than 256 KiB of redraws restores alternate screen, mouse `any`, `?1006`,
     bracketed paste and focus;
   - modes turned off later (`?1049l`, `?1000l`) are not restored;
   - an inline (normal-buffer) session restores its full scrollback text;
   - a 6.0 snapshot written into a 5.3 terminal gives the same state;
   - the marker excludes bytes written after it.
2. **Sequenced output and the snapshot command.** Tests extend `tests/unit/services/terminals/terminal-service.test.ts`. Files: `terminal-service.ts`, `shared/contracts/events.ts` and
   `commands.ts`, then `electron/main/ipc.ts` and preload. Thin plumbing; that file count is the
   reason this is one task. Tests:
   - `seq` increments per flushed batch;
   - with output flowing concurrently, a snapshot's `seq` covers exactly the bytes in the snapshot;
   - an exited session serves its final snapshot until `releaseSnapshot`;
   - an unknown id returns `null`.
3. **Renderer restore.** Files: `TerminalPane.tsx` and `src/lib/desktop-client.ts`. Implement the §3.3 renderer
   algorithm and §3.4 viewport memory. Update the hand-rolled `terminals` mock in
   `tests/unit/terminals/TerminalPane.test.tsx`; per `mem-2026-07-21-…-4e35b6`, any new client method the
   pane calls breaks it. Tests: held events with `seq ≤ snapshot.seq` are dropped; later ones are written in order.
4. **Remove the replay buffer.** Files: `use-terminal-runtime.ts`, `use-floating-shell-actions.ts` and
   `replay-buffer.ts`. Wire `releaseSnapshot`, and update the tests listed in §3.6.
5. **E2E** (`tests/e2e/`, extending, not replacing, `terminal-workspace-switch-content.test.ts`):
   - a fixture program that enables `?1049h` + `?1000h` + `?1006h` and then prints more than 256 KiB. After an
     in-workspace session switch away and back, a wheel event over the pane reaches the program (it echoes
     the mouse report to a file or its screen);
   - an inline program printing more than 256 KiB: after the round-trip, the earliest lines are still reachable by
     scrolling;
   - a floating shell that exits, gets minimized and is reopened still shows its final output.

## 7. Out of scope

- Persisting terminal state across app restarts. Agent resume (`register_agent_session`) covers that.
- Changing how Codex is launched (e.g. forcing `--no-alt-screen`).
- XBP PTY-inspect behavior. The mirror gains a reader; its epoch, watermark and stamp semantics are untouched.

## 8. Immediate workaround

Until this ships, restart the affected Codex session (resume is fine). On startup Codex sends the alt-screen and
mouse modes again. After the fix ships, already-broken panes recover on their next remount, because the
mirror has held the correct state all along.
