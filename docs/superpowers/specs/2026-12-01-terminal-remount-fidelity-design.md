# Terminal remount fidelity — keep each session's xterm alive across remounts

**Date:** 2026-12-01 · **Status:** implemented · **Revision:** 3 (spec-refining round 1: F1–F6; round 2: R2-1–R2-3)
**Replaces:** the renderer replay buffer (`src/features/terminals/logic/replay-buffer.ts`, commit `1d836f31`)
**Related:** memory `mem-2026-12-01-terminal-not-scrollable-after-remount-c146f7`; approved R2 design
`docs/superpowers/specs/2026-07-20-xbp-resize-on-watch-14all-design.md` §5

## 1. Goal

A terminal pane in ai-14all must behave like the same program opened in a real terminal (iTerm,
Terminal.app): what the user sees and can do in a pane must not depend on whether React happened to
unmount and remount it. In particular, **backward inspection of an agent conversation must keep
working** for the whole life of the session:

- for alt-screen TUIs (Codex): the mouse wheel reaches the app, which scrolls its own transcript;
- for inline TUIs and shells (Claude Code, zsh): xterm's native scrollback holds the full history.

**Acceptance invariant:** after any remount, the pane's terminal state is equivalent to the state of a
pane that was never unmounted. That covers active buffer (normal/alternate), both buffers' contents, the
full retained scrollback (`TERMINAL_SCROLLBACK_ROWS` = 10 000), cursor position and visibility, saved
cursor (DECSC), scroll region (DECSTBM), charsets, tab stops, every input-affecting mode including mouse
tracking *and* encoding, in-progress parser state (a sequence split across the remount), the user's
viewport position, and the R2 phone-watch presentation. It also covers how all of these respond to
output and resizes that arrive after the remount.

This revision meets the invariant **by identity, not by reconstruction**: the remounted pane shows the
*same* `Terminal` object that was never disposed. No terminal state is copied, serialized or re-derived.

## 2. Problem

Observed: the Codex pane in the blackroom workspace no longer scrolls with the mouse wheel.

Root cause (reproduced with `@xterm/headless`):

1. Codex 0.164 runs in alternate-screen mode by default (`codex --help`: `--no-alt-screen` "Runs the
   TUI in inline mode, preserving terminal scrollback history"). Captured startup output:
   `ESC[?2004h ESC[?1004h … ESC[?1049h … ESC[?1000h ESC[?1002h ESC[?1003h ESC[?1006h`. These are sent
   **once**, at startup. Wheel scrolling of the transcript depends on mouse tracking being active in the
   terminal so wheel events are delivered to Codex.
2. A pane remounts on an in-workspace session switch (and other paths: floating-shell popover, layout
   changes). `TerminalPane`'s mount effect creates a **new** `Terminal` and its cleanup **disposes** it
   (`TerminalPane.tsx:215`, `:362`). The fresh xterm is repopulated from `replay-buffer.ts`, which keeps
   only the last `REPLAY_LIMIT` = 256 KiB of raw bytes.
3. Once a session has produced more than 256 KiB, the startup mode sequences have been trimmed away.
   The fresh xterm ends up in the **normal buffer with mouse tracking `none`**. Wheel events never reach
   Codex.

Simulation (Codex startup + N redraw frames through `appendBoundedReplay`, replayed into a fresh terminal):

| frames | replay contains `?1049h` | buffer    | mouse tracking |
|--------|--------------------------|-----------|----------------|
| 100    | yes                      | alternate | any            |
| 2000   | no                       | normal    | none           |

Terminal state is the cumulative result of the whole stream, so no bounded suffix reproduces it.

### 2.1 Why not reconstruct the state (rejected designs)

Two reconstruction designs were considered and rejected because each is a second, partial representation
of terminal state that diverges from xterm's real state:

- **Mode prelude** prepended to the raw tail: a hand-written partial emulator.
- **Revision 1: serialize the main-process `PtyMirror`** (`@xterm/addon-serialize`) and restore the fresh
  pane from it. Round-1 review produced executed counterexamples (headless 6.0 → xterm 5.3):
  - F1: saved cursor and scroll region are not serialized. `abc ESC7 \r\n zz` → snapshot → `ESC8 X` gives
    `Xbc` instead of `abcX`. `CSI 2;4 r` is lost.
  - F2: a sequence split at the snapshot boundary (`…ESC[?100` | `6h`) loses parser continuation.
  - F3: mirror writes are queued and resizes are synchronous, so the mirror's reflow history can differ
    from the renderer's.
  - F4: a valid 10 000-row, 200-column colored scrollback serializes to 12 MiB, which forced a cap that
    drops retained history.
  - F5: a saved `viewportY` index points at different content once rows are trimmed.
  - F6: restoring the phone-width mirror during a watch replaces R2's frozen pre-watch wide render.

  Each fix would add more reconstructed state, such as private parser fields, a resize-ordered marker
  stream or a scrollback transport. That is the same failure class as the prelude.

The renderer already holds a terminal with exactly the right state: the one it is about to dispose.
The fix is to stop disposing it.

## 3. Design

### 3.1 A renderer-side terminal registry owns one `Terminal` per session

New module `src/features/terminals/logic/terminal-registry.ts` (non-React). It owns a
`Map<sessionId, TerminalEntry>` whose entries outlive any pane:

```ts
type TerminalEntry = {
  term: Terminal;            // xterm 5.3, created once, opened once into the parking host
  fitAddon: FitAddon;
  searchAddon: SearchAddon | null;   // lazily loaded on first Cmd+F, kept for the entry's life
  attachedTo: symbol | null;         // attach token of the pane currently showing it
  lastTitle: string | null;
  watch: WatchState;                 // §3.5 (moved out of usePhoneWatchState)
  released: boolean;
};
```

API (all synchronous):

- `write(sessionId, data)` writes the bytes into the entry, creating it first if needed. It replaces
  `recordReplayOutput` in the runtime's output handler (`use-terminal-runtime.ts:123`). That handler
  already drops output for unknown sessions, so the registry never creates entries for orphan sessions.
- `attach(sessionId, container): AttachHandle` creates the entry if needed and moves `term.element` into
  `container`. The handle carries the attach token, `term`, `fitAddon` and `whenMeasured(cb)` (§3.3.1).
- `detach(handle)` moves the element back to the parking host. It does nothing if `handle`'s token is
  no longer the entry's `attachedTo`, because a newer pane took the entry over.
- `release(sessionId)` disposes the entry. If the entry is attached, disposal is deferred until its
  `detach`.
- `start()` installs the global watch subscription (§3.5.2) and creates the parking host. It is
  idempotent and called by `use-terminal-runtime` before it installs its output handler.
- `getWatch` / `subscribeWatch` / `dismissPleat` / `readPleatBytes`, covered in §3.5.

**Element lifecycle.** xterm 5.3's `open()` builds a new element on every call
(`node_modules/xterm/src/browser/Terminal.ts:391–407`), so it is called **once**, when the entry is
created, into a registry-owned **parking host**. The parking host is a
`<div aria-hidden="true" style="display:none">` appended to `document.body`. Later moves reparent
`term.element` with `appendChild`, the same pattern VS Code's terminal uses. A parked terminal is
therefore in the same condition as today's hidden pane: it is in the document under `display:none`
and keeps parsing writes. That hidden-pane path is already proven: `visible=false` keeps the pane mounted
with `display:none`, and output is still written to it.

**Output path.** The rAF coalescing and 256 KiB hard-cap drain move from `TerminalPane` (`:318–348`)
into the entry unchanged. The R2 freeze check runs there too (§3.5). This is the **only** writer of PTY
output into the terminal. `TerminalPane` no longer subscribes to `terminals.onOutput`, so no byte can
be written twice or skipped.

**Single-attachment invariant.** An entry shows in at most one container. When `attach` is called on an
entry that is already attached, the last attach wins: the element moves, and the previous handle's
`detach` becomes a no-op because of the token check. React runs a remount's old cleanup before its new
mount effect, so normally the entry is parked in between. The token makes StrictMode double-mounts and
out-of-order cleanups safe as well.

### 3.2 What each finding becomes

| Finding | Why it no longer exists |
|---|---|
| F1 saved cursor / scroll region / other unserialized state | Nothing is serialized. The same `Terminal` retains all state. |
| F2 split escape sequence at the boundary | There is no boundary. The parser state lives in the same object, and the next byte continues it. |
| F3 output/resize ordering | There is no second emulator to keep in order. Output and resize reach the renderer xterm through the same paths, in the same order, as for a pane that is never unmounted. A parked terminal is not resized, exactly like today's hidden pane. |
| F4 12 MiB scrollback cap | Nothing is transported. The renderer xterm keeps its own 10 000-row scrollback. |
| F5 index-based viewport | §3.4: no saved anchor. xterm's own `ydisp` follows trims and reflow exactly as in the reference, and the DOM is resynced from it. |
| R2-1 marker disposed by widening reflow | §3.4: no marker. The reference's own reflow arithmetic applies to the parked terminal. |
| R2-2 queued output drained under a later watch state | §3.5.2: each chunk is routed by the ownership in effect when it arrived, using the new `wasPhoneOwned` event field and an ordered queue. |
| R2-3 fit before metrics after hidden open | §3.3.1: `whenMeasured` retries until `proposeDimensions()` is valid, then fits and sends PTY geometry. |
| F6 phone-watch freeze | §3.5: the freeze state and capture buffer live in the entry, so the frozen wide render is the same object, and narrow-epoch bytes are diverted even while the session is parked. |

The main-process `PtyMirror` and XBP are **untouched** by this design. The only main-process change is
the `wasPhoneOwned` field on the app-internal watch-state event (§3.5.2).

### 3.3 `TerminalPane` becomes an attach/detach view

The mount effect (keyed on `session.id`) becomes:

1. `handle = registry.attach(session.id, containerRef.current)`.
2. Install pane-scoped hooks on `handle.term`: `attachCustomKeyEventHandler` (Shift+Enter, Cmd+F,
   Cmd+K; the call replaces any previous handler), and `onTitleChange` → `onTitleChange` prop. If
   `entry.lastTitle` is set, call `onTitleChange(lastTitle)` immediately, because titles emitted while
   parked are recorded by the entry (it keeps its own `onTitleChange` listener).
3. Apply the current `fontSize` and `theme` options, since they may have changed while the entry was parked.
4. `handle.whenMeasured(cb)` (§3.3.1) runs once the terminal has valid character metrics in its new
   container. `cb` runs `fitPreservingScroll(term, fitAddon)`, the same function the ResizeObserver path
   uses, then sends the PTY resize if the session is live, then calls `syncViewportFromBuffer` (§3.4).
   This is today's **show** path, and a remount is now literally "hidden → shown". A parked terminal goes
   through the same resize code a mounted pane goes through when its container changes size.
5. Cleanup: cancel any pending `whenMeasured`, dispose the pane-scoped listeners, then
   `registry.detach(handle)`. It **never** calls `term.dispose()`, and it saves no scroll position (§3.4).

#### 3.3.1 Measurement readiness (attach after a hidden open)

Every entry is opened while hidden, in the parking host, so xterm cannot measure character cells at
`open()`. xterm 5.3 measures later, from its `RenderService` intersection callback, once the element is
visible. `fit()` does not wait for that callback. Before it, `fit()` and the ResizeObserver both see
0×0 cells and do nothing. A single next-frame fit is therefore not enough: in round-2 review, a real
Chromium run with xterm 5.3 and FitAddon 0.11 stayed at the 80×24 spawn geometry in an 800×400 container.

`whenMeasured(cb)` uses FitAddon's public readiness signal. `fitAddon.proposeDimensions()` returns
`undefined` while `css.cell.width` or `css.cell.height` is 0 (`@xterm/addon-fit` `proposeDimensions`):

1. On each animation frame after attach, call `proposeDimensions()`. As soon as it returns a value with
   `cols > 0 && rows > 0`, run `cb` once and stop.
2. If 120 frames (about 2 s) pass without valid metrics, for example because the container is still
   0-sized or the pane is `visible=false`, stop polling. Re-arm on the next `term.onRender` and on the next
   ResizeObserver callback; each of them re-runs step 1. A shell event (`terminal-measure-deferred`) is
   logged once per attach.
3. The poll is tied to the attach token. Detaching, or a newer attach, cancels it. A `visible=false` pane
   does not poll; the existing visibility effect calls `whenMeasured` when the pane is shown.

The same helper replaces today's single deferred fit at mount (`TerminalPane.tsx:291–299`) and the
show-path fit (`:434–435`). The geometry is always sent to the PTY after metrics are valid, with no user
resize and no font-option change needed.

`onData` → `terminals.sendInput` is registered once, by the entry (the session id is fixed). Keystrokes
can only originate from an attached, focused terminal. The existing font, theme, visibility, focus,
`fitSignal` and ResizeObserver effects keep operating on `handle.term`/`handle.fitAddon`. Find-bar state
stays pane-local React state. The `SearchAddon` lives in the entry, and the `onDidChangeResults`
subscription is per attach.

### 3.4 Viewport position: the buffer is authoritative; no anchor is saved

Revision 2 saved an `IMarker` anchor. Round-2 review showed that xterm also **disposes markers during a
widening reflow**, when wrapped continuation rows are joined (`BufferReflow.ts`, marker handling in
`Buffer.ts`), even though no history was trimmed. Fixture: at 5 columns, write `p0`…`p9`, then wrapped
`abcdefghij`, then `t0`…`t9`; scroll to row 11; resize to 10 columns. The marker is disposed, so the
trim fallback jumped to row 0. The never-unmounted reference stayed at viewport 11. A saved anchor of
any kind is a second record of a position that xterm already maintains. It diverges whenever xterm's own
adjustment rule differs from the anchor's rule.

**Rule: the parked or hidden `Terminal`'s own buffer state, `buffer.ydisp` and
`BufferService.isUserScrolling`, is the only viewport state.** It runs the same code as the reference
pane under every mutation:

- output while scrolled up keeps `ydisp` fixed (`BufferService.ts:93–95`);
- trimming decrements it, clamped at 0 (`BufferService.ts:100–101`, `Buffer.ts:225`);
- reflow on resize uses xterm's own reflow arithmetic, the one the reference got in the fixture above;
- output while at the bottom follows the bottom.

Nothing is saved on park or hide, and nothing is written back on attach or show. The pane's resize on
attach is the ResizeObserver path's `fitPreservingScroll` (§3.3 step 4), so a remount behaves like a
mounted pane whose container changed size.

Implementation detail (xterm 5.3.0): `measured` first clears a stale `_ignoreNextScrollEvent`
(`clearStaleScrollIgnore`) before the fit. `syncViewportFromBuffer` then calls `viewport.reset()` so the
DOM follows the buffer. Both rely on private xterm 5.3.0 members and are pinned to that version.

**The DOM must follow the buffer, never the reverse.** Hiding or reparenting resets the viewport
element's `scrollTop` to 0. xterm 5.3 ignores scroll events while the element has no `offsetParent`
(`Viewport.ts:185–187`), so the buffer is not corrupted while parked. After the element becomes visible
again, however, `Viewport._lastScrollTop` still holds the old value. `syncScrollArea()` therefore sees
no change (`Viewport.ts:162`) and leaves DOM `scrollTop` at 0. The next wheel event would then scroll
relative to the top. `syncViewportFromBuffer(term)` (new, `logic/xterm-viewport-sync.ts`) forces the
buffer→DOM direction by calling `term._core.viewport.reset()` once metrics are valid. `reset()` clears
`_lastScrollTop` and schedules `syncScrollArea()`, which sets `scrollTop = ydisp × rowHeight` with
`_ignoreNextScrollEvent` set (`Viewport.ts:91–101`, `:133–138`). This is a private API pinned to
`xterm@5.3.0`. A unit test asserts the method exists, so an upgrade fails loudly instead of silently
reintroducing the jump. The real-layout regression (task 1) asserts the resulting `scrollTop` and wheel
behavior.

This **removes** today's raw-index `savedScrollRef` (`TerminalPane.tsx:121`, `:425–443`). It had the F5
defect for a long-hidden pane, and its comment's premise ("output while hidden auto-scrolls viewportY")
holds only when the user was already at the bottom. If the hide/show regression in task 3 contradicts
this, the response is to investigate xterm's behavior, not to reintroduce an index.

### 3.5 Phone watch (R2) state moves into the registry

Today `usePhoneWatchState` keeps `frozenRef`, the capture buffer, the chip and the pleat in pane-local
refs and state, and only subscribes to `onWatchState` while a pane is mounted. A remount therefore
loses the freeze (F6). Worse, a watch that starts while the pane is unmounted is never seen.

#### 3.5.1 State ownership

- The `applyEvent` state machine (new watch vs. same watch, idempotent duplicate `ended`) moves verbatim
  into a per-session `WatchState` held by the registry. The entry's output path diverts bytes into
  `captureWatchBytes` while frozen, whether the entry is attached or parked.
- `usePhoneWatchState(sessionId)` becomes a thin `useSyncExternalStore` view over
  `registry.subscribeWatch/getWatch`. It keeps its return shape (`chip`, `pleat`, `readPleatBytes`,
  `dismissPleat`), so `PhoneWatchChip` and `PhoneWatchPleat` do not change. `frozenRef` and
  `captureWatchBytes` leave the hook's public shape.

A remount during a watch shows the same `Terminal`, which still holds the pre-watch wide render with no
narrow bytes written into it. It also shows the same chip and pleat. On watch-end the pane unfreezes and
re-fits exactly as today (R2 §5, R1 §4).

#### 3.5.2 Per-segment ownership: which watch state applies to each output chunk

Correctness rule: **each output chunk is routed by the ownership that was in effect when it arrived**,
never by the state at some later drain time. Revision 2 queued output until the `getWatchState` seed
settled, then drained the queue under the final state. Round-2 review gave two counterexamples:

- (A) queued `WIDE`, then live `owned:true`, then a stale seed → `WIDE` was captured instead of displayed;
- (B) live `owned:true`, then queued `NARROW`, then live `owned:false`, then the seed → `NARROW` was
  painted into the wide view.

The protocol has three parts:

1. **One global subscription, installed first.** The registry's `terminals.onWatchState` subscription is
   installed when the registry starts. `use-terminal-runtime` starts it in the same effect, *before* it
   installs its output handler, so no output can be written before the subscription exists. Live events
   update a `Map<sessionId, WatchState>` for **every** session, including sessions with no entry yet.
   A watch event for a session that later gets an entry is therefore never missed.
2. **Ownership before the first event comes from the event.** `TerminalWatchStateEvent` gains
   `wasPhoneOwned: boolean`: the ownership the main process had last delivered for that session
   *immediately before* this event. A same-watch geometry update or re-assert has `true → true`; a new
   watch has `false → true`; an end has `true → false`; a duplicate end has `false → false`. The main
   process knows this at emit time: `PtySubscriptionRegistry` already tracks the last-delivered
   ownership (`lastEmitted`, `pty-subscription-registry.ts:114–121`). The global `lastEmitted` dedupe is
   unchanged. A separate per-session `deliveredOwned` map in `PtySubscriptionRegistry.notifyWatchState`
   supplies `wasPhoneOwned`. `toWatchStatePayload`
   (`electron/main/ipc.ts:280–289`) forwards it. This is an app-internal renderer contract, not the XBP
   protocol.
3. **An ordered queue resolves the initial state.** When an entry is created and its session has **no**
   entry in the watch map, its ownership is *unresolved*, so it requests the seed
   (`terminals.getWatchState`). While unresolved, the entry appends output chunks *and* this session's
   live watch events to one queue, in arrival order. Ownership resolves at whichever comes first:
   - **the first live event for the session:** chunks queued before it are routed by its `wasPhoneOwned`.
     The event is then applied, and later chunks are routed by the state that results. The seed is
     retired whenever it settles, as in the existing seed-vs-live-event rule. This fixes (A) and (B):
     in (A), `owned:true` has `wasPhoneOwned:false`, so `WIDE` is displayed; in (B), `NARROW` follows
     `owned:true` and is captured.
   - **the seed settling first:** queued chunks are routed by the seed. A `null` seed means not owned.

   After resolution the queue drains in order, and the entry routes each later chunk on arrival.
   Entries whose session already has a watch-map entry start resolved and never queue.

**Ordering assumption, stated explicitly.** Output and watch events arrive in emission order, because
both are `webContents.send` messages to the same frame. The existing R2 freeze already relies on this,
since it flips `frozenRef` when a watch event arrives. The seed-first branch also assumes that an
`invoke` reply which settles before any live event reflects a state no older than every chunk already
queued. If a later live event's `wasPhoneOwned` contradicts the ownership the seed applied, the
registry logs `terminal-watch-seed-inconsistent`. It cannot recall bytes already written. This residual
risk applies only to sessions adopted while a watch was already active when the registry started, which
in practice means after a renderer reload (D4).

### 3.6 Lifecycle and exited sessions (D1)

- **Create:** on the first `write` or `attach` for a session id, whichever comes first.
- **Exit:** the entry is **kept**. The pane keeps showing the final output, like a real terminal after
  its program exits. This is a behavior change for slotted panes (decision D1). Today
  `use-terminal-runtime.ts:234` and `:336` clear their replay buffer on exit/error. Floating shells
  already kept their output (spec §5.4).
- **Release:** `registry.release(id)` is called from `removeSession`
  (`src/features/terminals/hooks/use-terminal-session.ts:128`). Every removal path already goes through
  it: process removal, worktree removal, workspace removal
  (`src/app/hooks/use-workspace-removal.ts`, which now calls `removeSession` for every process of the
  removed workspace), floating-shell dismissal (`use-floating-shell-actions.ts:116`,
  `:190`) and orphan teardown. One call site therefore replaces the five `clearReplayOutput` calls.

### 3.7 Code removed

- `src/features/terminals/logic/replay-buffer.ts` and `tests/unit/terminals/replay-buffer.test.ts`.
- `recordReplayOutput` / `clearReplayOutput` call sites in `src/app/hooks/use-terminal-runtime.ts` and
  `src/app/hooks/use-floating-shell-actions.ts`, and their assertions in
  `tests/unit/app/use-terminal-runtime.test.tsx`, `tests/unit/terminals/use-terminal-runtime.test.ts`
  and `tests/unit/app/use-floating-shell-actions.test.ts`.
- `TerminalPane`'s own `terminals.onOutput` subscription, `term.dispose()`, `savedScrollRef` and its
  hide/show save–restore, and the single deferred initial fit (replaced by `whenMeasured`).
- The stale "replay-on-mount" wording in `FloatingShellPopover.tsx:54`.

## 4. Decisions

- **D1 — exited slotted panes keep their final output** until the process is removed (`removeSession`).
  This gives real-terminal parity. Keeping today's clear-on-exit would contradict the §1 invariant.
- **D2 — keep the renderer `Terminal` alive; do not reconstruct state.** This supersedes revision 1's
  "main-process mirror snapshot" (rejected in §2.1 on F1–F6). The mirror stays an XBP-only component.
- **D3 — full 10 000-row scrollback, no cap.** Because nothing is serialized or transported, the
  retained history is whatever xterm retains, the same as a never-unmounted pane. This removes revision
  1's 8 MiB cap, which contradicted §1 (F4).
- **D4 — renderer reload is out of scope.** A renderer reload (crash, dev reload) loses all entries.
  The replay buffer it replaces has the same limitation, since it is also renderer-side. Recovering
  from a reload would need the reconstruction rejected in §2.1 and is not attempted.

## 5. Risks

- **Renderer memory.** Before this change, only mounted panes, including hidden ones, held an xterm.
  Now every live or exited, not-yet-removed session holds one. xterm 5.3 stores about 12 B per cell, so
  the worst case is 10 024 rows × 200 cols ≈ 24 MB per session. Typical sessions use far less, because
  lines are allocated as rows arrive. The main-process mirror already holds the same order of memory per
  session. Measured (task 2, jsdom + Node, `--expose-gc`, 10 registry entries at 200×24 with 10 000
  rows of scrollback, each filled with 10 024 full lines): about **29 MB per entry**, 290 MB for all 10.
  Of that, 5.6 MB per entry is JS heap (`heapUsed`) and 23.5 MB is the typed-array cell storage
  (`arrayBuffers`, off-heap), matching the 12 B/cell estimate. Mitigation, if it is ever needed, is a
  separate decision. This design does not cap scrollback (D3).
- **Reparenting under the DOM renderer.** In round-2 review, a real Chromium run with xterm 5.3 and
  FitAddon 0.11 kept the same element across reparenting, preserved DECSC state and raised no page
  errors. jsdom cannot verify layout or measurement. All geometry and scroll assertions are therefore
  real-layout regressions in the Electron e2e suite (task 6), not jsdom smoke tests.
- **Private xterm API.** `syncViewportFromBuffer` calls `term._core.viewport.reset()` (§3.4), pinned to
  `xterm@5.3.0`. A unit test asserts the method exists. Upgrading xterm requires re-verifying it.
- **Parked DOM visible to e2e selectors.** Memory `mem-2026-06-18-…-7c27ad` records that an earlier
  "keep every in-workspace session mounted" design (Candidate A) broke about 10 e2e files through hidden
  sibling slots. This design is different in kind. Panes still unmount, and slot and pane DOM, including
  `[data-terminal-session-id]`, are unchanged. However, parked `.xterm` elements do exist under the
  parking host. 12 e2e files reference `.xterm` selectors, with 23 direct `.xterm`/`.xterm-rows`
  locators. Mitigation: the parking host carries `data-terminal-parking-host`. Task 5 audits e2e
  selectors that match `.xterm*` or terminal text outside a `[data-terminal-session-id]` scope and
  scopes them. It then runs the **full** e2e suite, not only the new cases, before completion.
- **Release while attached.** Disposal is deferred to `detach` (§3.1). A test covers
  `release` → `detach` ordering in both directions.
- **Accessibility.** `screenReaderMode` trees of parked terminals sit under an `aria-hidden` host, so
  they are not announced.

## 6. Task breakdown

Each task is test-first and touches at most 3 production files. Tests live under `tests/unit/terminals/`.
The equivalence tests are **differential**: a *reference* xterm 5.3 `Terminal` (jsdom), never
unmounted, gets the same byte/resize script as the pane under test, which is unmounted and remounted
mid-script. The test asserts buffer text, `cursorX/Y`, `buffer.active.type`, `term.modes` (including
`mouseTrackingMode`), `viewportY`, and the pane's `Terminal` identity across the remount.

1. **Registry core.** Files: `logic/terminal-registry.ts` (new) and `logic/xterm-viewport-sync.ts` (new).
   Tests (`terminal-registry.test.ts`, `xterm-viewport-sync.test.ts`):
   - `attach` after `detach` returns the same `Terminal`; `open()` runs exactly once per entry;
   - **continuation fixtures from round 1**, written split across a park/attach and checked against the
     reference:
     - F1a: `abc ESC7 \r\n zz` | park | `ESC8 X` → line 0 is `abcX`;
     - F1b: `CSI 2;4 r` | park | a line feed at the region's bottom scrolls only rows 2–4;
     - F2: `abc ESC[?100` | park | `6h` → text `abc`, mouse encoding SGR (asserted via the mouse report
       emitted on a synthetic wheel event);
     - Codex startup + more than 256 KiB of redraws | park | attach → alternate buffer, mouse `any`,
       SGR encoding, bracketed paste and focus reporting;
     - modes turned off later (`?1049l`, `?1000l`) stay off;
   - F3: the scripted sequence `resize 5 cols`, `abcdefghij\rZ`, park, `resize 10 cols` (main side,
     not applied to the parked pane), attach + fit → matches the reference given the same renderer-side
     resize sequence;
   - F4: inline session with the full 10 000-row scrollback at 200 cols with alternating SGR colors |
     park | attach → line 0 of scrollback matches the reference (no rows dropped);
   - **viewport, differential against the reference, with `viewportY` asserted:**
     - F5 trim kept: `scrollback: 5`, scroll to `L3`, park, write until two rows trim, attach → same
       `viewportY` and top line as the reference (`L3`);
     - F5 trim lost: `L3` itself is trimmed → same as the reference (0);
     - **R2-1 reflow:** at 5 cols write `p0`…`p9`, wrapped `abcdefghij`, `t0`…`t9`; scroll to row 11;
       park; attach and resize to 10 cols through the attach path → `viewportY` and top line equal the
       reference (11 / `t0`);
     - reflow plus trim in the same park;
   - `syncViewportFromBuffer`: `term._core.viewport.reset` exists for the installed xterm, and the helper
     calls it once;
   - single-attachment: a second `attach` steals the element and the stale handle's `detach` does nothing;
     `release` while attached defers disposal to `detach`;
   - `whenMeasured` logic, with `proposeDimensions` stubbed: it polls until defined, runs `cb` exactly once,
     re-arms on `onRender` or ResizeObserver after the 120-frame budget, and is cancelled by detach or a
     newer attach;
   - memory measurement for 10 full-scrollback entries, recorded in §5.
2. **Watch-event `wasPhoneOwned`.** Files: `shared/contracts/events.ts`,
   `services/pty-inspect/pty-subscription-registry.ts` and `electron/main/ipc.ts`. Tests (extend
   `tests/unit/services/pty-inspect/pty-subscription-registry.test.ts`): new watch is `false → true`;
   a geometry update or re-assert is `true → true`; an end is `true → false`; a duplicate end is
   `false → false`; with two sessions, each session's value is tracked independently.
3. **Watch state into the registry.** Files: `terminal-registry.ts` and `hooks/use-phone-watch-state.ts`.
   Move the existing hook tests to the registry level and add:
   - **F6**: write distinct wide content, start a watch (`phoneOwned: true`), write distinct narrow content,
     unmount and remount the pane → the `Terminal` still shows the wide content with no narrow bytes,
     the chip and pleat are present, and the pleat bytes contain the narrow content. Watch-end → the
     pane unfreezes and later output is written;
   - a watch that **starts while parked** diverts bytes the same way;
   - a watch event for a session **before its entry exists** is applied when the entry is created, which
     never queues;
   - **per-segment routing (R2-2)**, each case with output on both sides of the live events and the seed
     settling last:
     - (A) `WIDE` | live `owned:true (was false)` | `NARROW` | stale seed `false` → `WIDE` written,
       `NARROW` captured;
     - (B) live `owned:true (was false)` | `NARROW` | live `owned:false (was true)` | `WIDE2` | seed →
       `NARROW` captured, `WIDE2` written;
     - (C) `NARROW0` | live same-watch `owned:true (was true)` | `NARROW1` | seed → both captured;
     - (D) seed `owned` settles first with no live events → queued chunks captured; seed `null` → written;
     - (E) after resolution, a contradicting `wasPhoneOwned` logs `terminal-watch-seed-inconsistent`;
   - the existing seed-vs-live-event and duplicate-`ended` state cases, unchanged.
4. **`TerminalPane` attach/detach.** Files: `components/TerminalPane.tsx`. Update
   `tests/unit/terminals/TerminalPane.test.tsx` and its hand-rolled `terminals` mock (per
   `mem-2026-07-21-…-4e35b6`). Tests: unmount does not dispose the terminal; remount reuses it, and
   `whenMeasured` triggers fit, PTY resize and viewport sync; hide/show saves and restores no index; the
   last title is replayed on attach; font size and theme changed while parked are applied on attach; the
   pane makes no `onOutput` subscription.
5. **Wire the runtime and remove the replay buffer.** Files: `use-terminal-runtime.ts`,
   `use-floating-shell-actions.ts` and `use-terminal-session.ts`. `registry.start()` runs before the
   output handler; `recordReplayOutput` → `registry.write`; `removeSession` → `registry.release`. Delete
   `replay-buffer.ts` and update the tests listed in §3.7. Tests: `start` precedes the first `write`; an
   exited slotted session keeps its entry until `removeSession` (D1); a floating-shell dismissal releases it.
6. **E2E and real-layout regressions** (`tests/e2e/`, extending, not replacing,
   `terminal-workspace-switch-content.test.ts`):
   - **R2-3 first attach after a hidden open:** a session whose output arrives before its pane mounts,
     so the entry is opened in the parking host, is then shown in a slot of known, non-default size with
     the font option unchanged. With no user resize, the program's `stty size` (and the pane's xterm
     `cols`/`rows`) equal the container-derived geometry, not 80×24. The same check runs for a remount
     into a differently sized slot;
   - **viewport DOM sync:** scroll up in an inline session, switch away, print past the retention limit,
     switch back → the top visible line matches the reference rule (§3.4), the viewport element's
     `scrollTop` equals `viewportY × rowHeight`, and one wheel tick moves one notch from that position,
     not from the top;
   - a fixture program that enables `?1049h` + `?1000h` + `?1006h` and then prints more than 256 KiB.
     After an in-workspace session switch away and back, a wheel event over the pane reaches the program,
     which echoes the received SGR mouse report to its screen;
   - an inline program printing more than 256 KiB: after the round-trip, the earliest lines are still
     reachable by scrolling;
   - a floating shell that exits, gets minimized and is reopened still shows its final output;
   - a slotted shell that exits, then a session switch away and back, still shows its final output (D1);
   - audit and scope `.xterm*` selectors (§5), then run the **full** e2e suite.

   Phone watch has no e2e harness for XBP peers. F6 and R2-2 are covered at the registry and component
   level (task 3).

## 7. Out of scope

- Persisting terminal state across app restarts or renderer reloads (D4). Agent resume
  (`register_agent_session`) covers restarts.
- Changing how Codex is launched (e.g. forcing `--no-alt-screen`).
- Any change to `PtyMirror`, `TerminalService` output batching or XBP PTY-inspect. The only IPC change
  is the additive `wasPhoneOwned` field on the app-internal `terminal/watchState` event (§3.5.2). No IPC
  command is added.

## 8. Immediate workaround

Until this ships, restart the affected Codex session (resume is fine). On startup Codex sends the alt-screen and
mouse modes again. A pane that is already broken stays broken until its session restarts. Its renderer
xterm has already lost the state, and this design does not reconstruct state (D2). Every session started
after the fix ships is immune.
