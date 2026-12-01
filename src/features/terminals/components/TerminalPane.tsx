import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { ITheme, Terminal } from "xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "xterm-addon-search";
import "xterm/css/xterm.css";
import type { TerminalSession } from "../../../../shared/models/terminal-session";
import { files, terminals } from "../../../lib/desktop-client";
import { logRendererShellEvent } from "../logic/shell-event-logger";
import {
	terminalRegistry,
	type AttachHandle,
} from "../logic/terminal-registry";
import {
	clearStaleScrollIgnore,
	syncViewportFromBuffer,
} from "../logic/xterm-viewport-sync";
import { usePhoneWatchState } from "../hooks/use-phone-watch-state";
import { PhoneWatchChip } from "./PhoneWatchChip";
import { PhoneWatchPleat } from "./PhoneWatchPleat";

const FIND_DECORATIONS = {
	matchBackground: "#5f4400",
	matchOverviewRuler: "#d7a300",
	activeMatchBackground: "#a37700",
	activeMatchColorOverviewRuler: "#ffcc33",
} as const;

type Props = {
	session: TerminalSession;
	visible: boolean;
	/** Boolean: is this the currently active pane? */
	focused?: boolean;
	/**
	 * Monotonically-increasing counter that bumps on every terminal selection
	 * (tab click or keyboard shortcut). Including it in the effect dep array
	 * ensures focus is reclaimed even when `focused` doesn't change (e.g.
	 * clicking the already-active tab after focus moved to the tab bar).
	 */
	focusSignal?: number;
	/**
	 * When true, the pane does NOT auto-grab keyboard focus even if it is the
	 * active/visible terminal. Set while a foreground surface that owns focus is
	 * open (e.g. the review overlay's symbol search), so the terminal does not
	 * yank focus back from that surface's input.
	 */
	suppressAutoFocus?: boolean;
	/**
	 * Monotonically-increasing counter that bumps when the user clicks the slot's
	 * refit action. On change the pane re-fits to its container and scrolls to
	 * the bottom — a manual recovery for the occasional "shell text vanished"
	 * state that otherwise needs a layout switch to force a re-fit.
	 */
	fitSignal?: number;
	/**
	 * xterm font size in px. Driven by the active layout's slot count so denser
	 * layouts read more rows/cols (1–2 slots: 12, 3–4: 11, 5–6: 10). Defaults
	 * to 12 when unspecified.
	 */
	fontSize?: number;
	/** xterm color theme matching the active app palette. */
	theme?: ITheme;
	onTitleChange?: (title: string) => void;
	onActivate?: () => void;
	/**
	 * Fires when DOM focus enters/leaves this pane's section (xterm's hidden
	 * helper textarea and the find bar live inside it; the slot header does
	 * NOT — spec §6). Drives the slot's data-focus="typing" state.
	 */
	onTypingFocusChange?: (hasFocus: boolean) => void;
};

/**
 * Attaches the session's registry-owned xterm terminal into this pane. The
 * terminal outlives the pane: unmount detaches it back to the registry's
 * parking host, where it keeps receiving output, and a remount re-attaches it.
 */
export function TerminalPane({
	session,
	visible,
	focused,
	focusSignal,
	suppressAutoFocus = false,
	fitSignal = 0,
	fontSize = 12,
	theme,
	onTitleChange,
	onActivate,
	onTypingFocusChange,
}: Props) {
	const watch = usePhoneWatchState(session.id);

	const containerRef = useRef<HTMLDivElement>(null);
	// The current attach. Effects check terminalRegistry.isCurrent(handle)
	// before fitting, resizing or scrolling, so a stale handle is inert.
	const handleRef = useRef<AttachHandle | null>(null);
	// Cancels the single active whenMeasured poll for this pane, if any.
	const cancelMeasureRef = useRef<(() => void) | null>(null);
	// Root element ref: used to mirror the live xterm font size and measured
	// geometry onto DOM attributes so e2e can assert them.
	const paneRootRef = useRef<HTMLElement | null>(null);
	// Holds the latest fontSize for the attach effect, which only re-runs on
	// session.id. Live changes are applied by the effect below.
	const fontSizeRef = useRef(fontSize);
	// Same pattern for the color theme.
	const themeRef = useRef(theme);
	// Tracks the last-handled fitSignal so the mount render is skipped (initial
	// value matches) and only genuine bumps trigger a manual re-fit.
	const fitSignalRef = useRef(fitSignal);
	const searchAddonRef = useRef<SearchAddon | null>(null);
	const searchResultsDisposeRef = useRef<{ dispose: () => void } | null>(null);
	const findInputRef = useRef<HTMLInputElement | null>(null);
	const paneInstanceIdRef = useRef(
		`pane_${session.id}_${Math.random().toString(36).slice(2, 8)}`,
	);
	const isLive = session.status === "running" || session.status === "idle";
	// Render-refreshed refs read by the attach effect and the measured callback.
	const visibleRef = useRef(visible);
	visibleRef.current = visible;
	const isLiveRef = useRef(isLive);
	isLiveRef.current = isLive;
	const onTitleChangeRef = useRef(onTitleChange);
	onTitleChangeRef.current = onTitleChange;

	const [findOpen, setFindOpen] = useState(false);
	const [findQuery, setFindQuery] = useState("");
	const [findCaseSensitive, setFindCaseSensitive] = useState(false);
	const [findResults, setFindResults] = useState({
		resultIndex: -1,
		resultCount: 0,
	});

	// The SearchAddon lives in the registry entry; the results subscription is
	// per attach.
	const ensureSearchAddon = useCallback((): SearchAddon | null => {
		if (searchAddonRef.current) return searchAddonRef.current;
		const handle = handleRef.current;
		if (!handle) return null;
		const addon = handle.ensureSearchAddon();
		searchAddonRef.current = addon;
		searchResultsDisposeRef.current = addon.onDidChangeResults(
			({ resultIndex, resultCount }) => {
				setFindResults({ resultIndex, resultCount });
			},
		);
		return addon;
	}, []);

	/**
	 * Fit the terminal to its container while preserving the scroll anchor.
	 *
	 * Anchor rule:
	 *  - Cursor visible in viewport → keep it at the same offset from the
	 *    viewport top (user is at the prompt / interacting with PTY input).
	 *  - Cursor NOT visible → user scrolled away to read history; restore
	 *    the previous viewportY as closely as possible.
	 */
	const fitPreservingScroll = useCallback(
		(term: Terminal, fitAddon: FitAddon) => {
			const buf = term.buffer.active;
			const cursorAbsY = buf.baseY + buf.cursorY;
			const viewportY = buf.viewportY;
			const cursorInView =
				cursorAbsY >= viewportY && cursorAbsY < viewportY + term.rows;
			const cursorOffset = cursorAbsY - viewportY;

			fitAddon.fit();

			if (cursorInView) {
				const newCursorAbsY =
					term.buffer.active.baseY + term.buffer.active.cursorY;
				const targetViewportY = newCursorAbsY - cursorOffset;
				const delta = targetViewportY - term.buffer.active.viewportY;
				if (delta !== 0) term.scrollLines(delta);
			} else {
				const delta = viewportY - term.buffer.active.viewportY;
				if (delta !== 0) term.scrollLines(delta);
			}
		},
		[],
	);

	// Test seam: mirror the terminal's fitted geometry onto the pane root after
	// every fit path (measured, ResizeObserver, fitSignal, font size) so e2e reads fresh values.
	const publishGeometry = useCallback((term: Terminal) => {
		paneRootRef.current?.setAttribute("data-terminal-cols", String(term.cols));
		paneRootRef.current?.setAttribute("data-terminal-rows", String(term.rows));
	}, []);

	// Starts the pane's single measurement poll for `handle`. Once xterm has
	// valid cell metrics, fit like the ResizeObserver path, size the PTY, and
	// resync the DOM scroll position from the buffer.
	const startMeasure = useCallback(
		(handle: AttachHandle) => {
			cancelMeasureRef.current?.();
			const measured = () => {
				// Belt-and-braces for a callback in flight in the same frame as a hide.
				if (!visibleRef.current || !terminalRegistry.isCurrent(handle)) return;
				const { term, fitAddon } = handle;
				// Before the fit: a resizing fit's own scrollTop write must keep
				// the flag it sets for the scroll event it fires.
				clearStaleScrollIgnore(term);
				fitPreservingScroll(term, fitAddon);
				if (isLiveRef.current) {
					terminals
						.resize(handle.sessionId, term.cols, term.rows)
						.catch(() => undefined);
				}
				syncViewportFromBuffer(term);
				publishGeometry(term);
			};
			cancelMeasureRef.current = handle.whenMeasured(measured);
		},
		[fitPreservingScroll, publishGeometry],
	);

	// Log pane mount/unmount.
	useEffect(() => {
		void logRendererShellEvent({
			event: "renderer-terminal-mounted",
			windowId: null,
			data: {
				terminalSessionId: session.id,
				paneInstanceId: paneInstanceIdRef.current,
				visible,
			},
		});
		return () => {
			void logRendererShellEvent({
				event: "renderer-terminal-unmounted",
				windowId: null,
				reasonKind: "renderer_drop",
				reason: "pane_unmounted",
				data: {
					terminalSessionId: session.id,
					paneInstanceId: paneInstanceIdRef.current,
				},
			});
		};
		// session.id is stable for the lifetime of this component instance.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [session.id]);

	// Attach the registry's terminal for this session. The registry owns the
	// Terminal, its output writes and keystroke forwarding; the pane only
	// installs pane-scoped hooks and detaches on unmount (never disposes).
	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;

		const handle = terminalRegistry.attach(session.id, container);
		const { term } = handle;
		handleRef.current = handle;

		term.attachCustomKeyEventHandler((event) => {
			// Shift+Enter: send literal newline so agent TUIs can distinguish it from
			// plain Enter. xterm maps keyCode 13 to '\r' regardless of shiftKey; we
			// intercept and send '\n' instead, which raw-mode apps read as distinct.
			// Must block on keypress too — otherwise xterm's _keyPress fires after our
			// keydown returns false (_keyDownHandled stays false) and sends '\r'.
			if (
				event.key === "Enter" &&
				event.shiftKey &&
				!event.ctrlKey &&
				!event.altKey &&
				!event.metaKey
			) {
				if (event.type === "keydown") {
					terminals.sendInput(session.id, "\n").catch(() => {});
				}
				return false;
			}
			if (event.type !== "keydown") return true;
			const key = event.key.toLowerCase();
			const isFindShortcut =
				key === "f" &&
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				!event.shiftKey;
			if (isFindShortcut) {
				ensureSearchAddon();
				setFindOpen(true);
				// Defer focus until the input has rendered.
				queueMicrotask(() => findInputRef.current?.select());
				return false;
			}
			const isClearShortcut =
				key === "k" &&
				(event.metaKey || event.ctrlKey) &&
				!event.altKey &&
				!event.shiftKey;
			if (!isClearShortcut) return true;
			term.clear();
			return false;
		});

		const onTitleChangeDispose = term.onTitleChange((title) => {
			onTitleChangeRef.current?.(title);
		});
		// Titles emitted while parked were recorded by the entry.
		const lastTitle = handle.lastTitle;
		if (lastTitle) onTitleChangeRef.current?.(lastTitle);

		// Font and theme may have changed while the entry was parked.
		term.options.fontSize = fontSizeRef.current;
		if (themeRef.current) term.options.theme = themeRef.current;

		if (visibleRef.current) startMeasure(handle);

		return () => {
			cancelMeasureRef.current?.();
			cancelMeasureRef.current = null;
			searchAddonRef.current?.clearDecorations();
			onTitleChangeDispose.dispose();
			searchResultsDisposeRef.current?.dispose();
			searchResultsDisposeRef.current = null;
			searchAddonRef.current = null;
			handleRef.current = null;
			terminalRegistry.detach(handle);
		};
		// The attach is tied to session.id only; isLive, visibility, font and
		// theme are read through refs and handled by the effects below.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [session.id]);

	// Apply font-size changes (layout density) without recreating the terminal.
	// A hidden pane only updates the option; the visibility effect refits on show.
	useEffect(() => {
		fontSizeRef.current = fontSize;
		const handle = handleRef.current;
		if (!handle || !terminalRegistry.isCurrent(handle)) return;
		const { term, fitAddon } = handle;
		const changed = term.options.fontSize !== fontSize;
		term.options.fontSize = fontSize;
		// Test seam: expose the LIVE xterm option read back from the instance
		// (not the React prop) so e2e verifies the terminal actually applied it.
		paneRootRef.current?.setAttribute(
			"data-terminal-font-size",
			String(term.options.fontSize),
		);
		if (!changed || !visible || !isLive) return;
		fitAddon.fit();
		publishGeometry(term);
		terminals.resize(session.id, term.cols, term.rows).catch(() => undefined);
	}, [fontSize, visible, isLive, session.id, publishGeometry]);

	// Apply color-theme changes (app palette) without recreating the terminal.
	useEffect(() => {
		themeRef.current = theme;
		const handle = handleRef.current;
		if (!handle || !theme || !terminalRegistry.isCurrent(handle)) return;
		handle.term.options.theme = theme;
	}, [theme]);

	// Log pane visibility changes.
	useEffect(() => {
		void logRendererShellEvent({
			event: visible ? "terminal-pane-visible" : "terminal-pane-hidden",
			windowId: null,
			data: {
				terminalSessionId: session.id,
				paneInstanceId: paneInstanceIdRef.current,
			},
		});
	}, [visible, session.id]);

	// Hide stops measurement; show re-measures. No viewport position is saved
	// or restored: the buffer's own ydisp is authoritative, and the measured
	// callback resyncs the DOM from it.
	const lastVisibleRef = useRef(visible);
	useEffect(() => {
		if (lastVisibleRef.current === visible) return;
		lastVisibleRef.current = visible;
		cancelMeasureRef.current?.();
		cancelMeasureRef.current = null;
		if (!visible) return;
		const handle = handleRef.current;
		if (!handle || !terminalRegistry.isCurrent(handle)) return;
		startMeasure(handle);
	}, [visible, startMeasure]);

	// Auto-focus the xterm instance when this pane becomes the active terminal,
	// so the user can type immediately without an extra click.
	// focusSignal is included in deps so the effect re-runs on every selection
	// event — even when focused stays true (e.g. re-clicking the active tab
	// after focus drifted to the tab bar button).
	// Skip if the find bar is open — the find input holds focus in that case.
	useEffect(() => {
		if (!focused || !visible || findOpen || suppressAutoFocus) return;
		handleRef.current?.term.focus();
	}, [focusSignal, focused, visible, findOpen, suppressAutoFocus]);

	// Manual refit + scroll-to-bottom, triggered by the slot's refit action.
	// Skips the mount run (initial signal matches the ref) so it only fires on
	// genuine bumps.
	useEffect(() => {
		if (fitSignalRef.current === fitSignal) return;
		fitSignalRef.current = fitSignal;
		if (!visible || !isLive) return;
		const handle = handleRef.current;
		if (!handle || !terminalRegistry.isCurrent(handle)) return;
		const { term, fitAddon } = handle;
		fitAddon.fit();
		publishGeometry(term);
		terminals.resize(session.id, term.cols, term.rows).catch(() => undefined);
		term.scrollToBottom();
	}, [fitSignal, visible, isLive, session.id, publishGeometry]);

	// Resize on container dimension changes via ResizeObserver.
	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;

		const observer = new ResizeObserver(() => {
			// Only fit/resize when the pane is actually visible.
			if (!visible || !isLive) return;
			const handle = handleRef.current;
			if (!handle || !terminalRegistry.isCurrent(handle)) return;
			const { term, fitAddon } = handle;
			fitPreservingScroll(term, fitAddon);
			publishGeometry(term);
			terminals.resize(session.id, term.cols, term.rows).catch(() => undefined);
		});

		observer.observe(el);
		return () => observer.disconnect();
	}, [isLive, session.id, visible, fitPreservingScroll, publishGeometry]);

	const runFind = useCallback(
		(direction: "next" | "prev", queryOverride?: string) => {
			const addon = searchAddonRef.current;
			if (!addon) return;
			const q = queryOverride ?? findQuery;
			if (!q) {
				addon.clearDecorations();
				setFindResults({ resultIndex: -1, resultCount: 0 });
				return;
			}
			const opts = {
				caseSensitive: findCaseSensitive,
				decorations: FIND_DECORATIONS,
			};
			if (direction === "next") addon.findNext(q, opts);
			else addon.findPrevious(q, opts);
		},
		[findQuery, findCaseSensitive],
	);

	const closeFind = useCallback(() => {
		searchAddonRef.current?.clearDecorations();
		setFindOpen(false);
		setFindResults({ resultIndex: -1, resultCount: 0 });
		handleRef.current?.term.focus();
	}, []);

	useEffect(() => {
		if (!findOpen) return;
		runFind("next");
	}, [findOpen, findQuery, findCaseSensitive, runFind]);

	const handleDragOver = useCallback((e: React.DragEvent) => {
		e.preventDefault();
	}, []);

	const handleDrop = useCallback(
		(e: React.DragEvent) => {
			e.preventDefault();
			const dropped = e.dataTransfer?.files;
			if (!dropped || dropped.length === 0) return;

			const paths = Array.from(dropped)
				.map((f) => files.getPathForFile(f))
				.filter(Boolean)
				.map((p) => p.replace(/([\\  !"#$&'()*,:;<>?@[\]^`{|}~])/g, "\\$1"));

			if (paths.length > 0) {
				terminals.sendInput(session.id, paths.join(" ")).catch(() => {});
			}
		},
		[session.id],
	);

	return (
		<section
			ref={paneRootRef}
			aria-hidden={visible ? "false" : "true"}
			className="shell-panel shell-terminal-pane"
			data-terminal-session-id={session.id}
			data-phone-watching={watch.chip ? "true" : "false"}
			onMouseDown={onActivate}
			onDragOver={handleDragOver}
			onDrop={handleDrop}
			onFocus={() => onTypingFocusChange?.(true)}
			onBlur={(e) => {
				// Ignore focus moves WITHIN the pane (e.g. xterm → find input).
				if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
				onTypingFocusChange?.(false);
				// §4 blur re-assert signal: the main process ignores this unless a
				// reclaimed watch exists for this session.
				terminals.notifyBlur(session.id).catch(() => {});
			}}
			style={{ display: visible ? "block" : "none" }}
		>
			<div ref={containerRef} className="shell-terminal-pane__viewport" />
			{watch.chip && (
				<PhoneWatchChip
					label={watch.chip.label}
					provider={watch.chip.provider}
					since={watch.chip.since}
				/>
			)}
			{watch.pleat && (
				<PhoneWatchPleat
					from={watch.pleat.from}
					to={watch.pleat.to}
					cols={watch.pleat.cols}
					rows={watch.pleat.rows}
					readBytes={watch.readPleatBytes}
					onDismiss={watch.dismissPleat}
				/>
			)}
			{findOpen && (
				<div
					className="shell-terminal-find"
					role="search"
					aria-label="Find in terminal"
					onMouseDown={(e) => e.stopPropagation()}
				>
					<input
						ref={findInputRef}
						autoFocus
						type="text"
						className="shell-terminal-find__input"
						aria-label="Find"
						placeholder="Find"
						value={findQuery}
						onChange={(e) => setFindQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								closeFind();
							} else if (e.key === "Enter") {
								e.preventDefault();
								runFind(e.shiftKey ? "prev" : "next");
							}
						}}
					/>
					<span className="shell-terminal-find__count" aria-live="polite">
						{findQuery
							? findResults.resultCount === 0
								? "No results"
								: `${findResults.resultIndex + 1} of ${findResults.resultCount}`
							: ""}
					</span>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label="Match case"
						aria-pressed={findCaseSensitive}
						data-active={String(findCaseSensitive)}
						onClick={() => setFindCaseSensitive((v) => !v)}
					>
						Aa
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label="Previous match"
						onClick={() => runFind("prev")}
					>
						<Icon name="chevron-left" />
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label="Next match"
						onClick={() => runFind("next")}
					>
						<Icon name="chevron-right" />
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label="Close find"
						onClick={closeFind}
					>
						<Icon name="close" fallback="×" />
					</Button>
				</div>
			)}
		</section>
	);
}
