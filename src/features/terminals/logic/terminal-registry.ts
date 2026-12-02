import { Terminal } from "xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "xterm-addon-search";
import { TERMINAL_SCROLLBACK_ROWS } from "../../../../shared/constants/terminal-geometry";
import type { TerminalWatchStateEvent } from "../../../../shared/contracts/events";
import { terminals } from "../../../lib/desktop-client";
import { logRendererShellEvent } from "./shell-event-logger";
import {
	applyWatchEvent,
	captureBytes,
	dismissPleat as dismissWatchPleat,
	resolveBaseline,
	routePending,
	type PendingItem,
	type PhoneWatchChipState,
	type PhoneWatchPleatState,
	type SessionWatch,
} from "./watch-routing";
import { whenMeasured, type FrameScheduler } from "./when-measured";

export const PARKING_HOST_ATTR = "data-terminal-parking-host";
export const HARD_CAP_BYTES = 256 * 1024;
export const TERMINAL_FONT_FAMILY =
	'"AI14All Terminal Powerline", "Meslo LG M DZ for Powerline", "Meslo LG M for Powerline", "Hack", ui-monospace, Menlo, Monaco, monospace';

export type DesktopTerminals = typeof terminals;

export type AttachHandle = {
	readonly token: symbol;
	readonly sessionId: string;
	readonly term: Terminal;
	readonly fitAddon: FitAddon;
	readonly lastTitle: string | null;
	ensureSearchAddon(): SearchAddon;
	whenMeasured(run: () => void): () => void;
};

export type TerminalRegistryDeps = {
	createTerminal(): { term: Terminal; fitAddon: FitAddon };
	client: Pick<
		DesktopTerminals,
		"sendInput" | "onWatchState" | "getWatchState"
	>;
	document: Document;
	frames: FrameScheduler;
	log(event: string, data: Record<string, unknown>): void;
	/** Publish `window.__ai14allTerminalRegistry` when `window.__ai14allE2eTerminalDebug === true`. */
	publishE2eSeam?: boolean;
	/** Clock for pleat close times; defaults to `Date.now`. */
	now?: () => number;
};

export type WatchView = {
	chip: PhoneWatchChipState | null;
	pleat: PhoneWatchPleatState | null;
};

export type TerminalDebugEntry = {
	sessionId: string;
	createdBy: "write" | "attach";
	writtenChars: number;
	parked: boolean;
	attachedEver: boolean;
	measuredEver: boolean;
	attached: boolean;
};

export type TerminalMemoryStat = {
	sessionId: string;
	rowsHeld: number;
	cols: number;
	altScreen: boolean;
	attached: boolean;
	released: boolean;
};

export type TerminalRegistry = {
	start(): void;
	write(sessionId: string, data: string): void;
	flush(sessionId: string): Promise<void>;
	attach(sessionId: string, container: HTMLElement): AttachHandle;
	detach(handle: AttachHandle): void;
	isCurrent(handle: AttachHandle): boolean;
	release(sessionId: string): void;
	has(sessionId: string): boolean;
	debugEntries(): TerminalDebugEntry[];
	/** Buffer sizes of live entries for memory reporting; reads xterm buffers only, never the DOM. */
	stats(): TerminalMemoryStat[];
	isReleased(sessionId: string): boolean;
	setAttachHold(on: boolean): void;
	/** Stable reference until the session's chip or pleat changes. */
	getWatch(sessionId: string): WatchView;
	subscribeWatch(sessionId: string, listener: () => void): () => void;
	readPleatBytes(sessionId: string): string;
	dismissPleat(sessionId: string): void;
};

type Measurement = { start(): void; cancel(): void };

type TerminalEntry = {
	sessionId: string;
	term: Terminal;
	fitAddon: FitAddon;
	searchAddon: SearchAddon | null;
	attachedTo: symbol | null;
	container: HTMLElement | null;
	/** The current attach is held (e2e seam): element stays parked, measurements wait. */
	held: boolean;
	measurements: Set<Measurement>;
	lastTitle: string | null;
	pending: string;
	rafId: number | null;
	disposed: boolean;
	createdBy: "write" | "attach";
	writtenChars: number;
	attachedEver: boolean;
	measuredEver: boolean;
	/** False until the first live watch event or the seed settles (§3.5.2). */
	watchResolved: boolean;
	/** Output chunks and this session's live events, in arrival order, while unresolved. */
	watchQueue: PendingItem[];
};

const EMPTY_WATCH_VIEW: WatchView = { chip: null, pleat: null };

type E2eWindow = Window & {
	__ai14allE2eTerminalDebug?: boolean;
	__ai14allTerminalRegistry?: {
		entries: TerminalRegistry["debugEntries"];
		holdAttach: TerminalRegistry["setAttachHold"];
	};
};

export function createTerminalRegistry(
	deps: TerminalRegistryDeps,
): TerminalRegistry {
	const entries = new Map<string, TerminalEntry>();
	const released = new Set<string>();
	let parkingHost: HTMLElement | null = null;
	let attachHold = false;
	let heldQueue: Array<{ entry: TerminalEntry; token: symbol }> = [];
	const now = deps.now ?? Date.now;
	const watchMap = new Map<string, SessionWatch>();
	const watchViews = new Map<string, WatchView>();
	const watchListeners = new Map<string, Set<() => void>>();
	let watchSubscribed = false;

	const setWatch = (sessionId: string, next: SessionWatch) => {
		watchMap.set(sessionId, next);
		const view = watchViews.get(sessionId);
		if (view && view.chip === next.chip && view.pleat === next.pleat) return;
		watchViews.set(sessionId, { chip: next.chip, pleat: next.pleat });
		for (const listener of watchListeners.get(sessionId) ?? []) listener();
	};

	const ensureParkingHost = (): HTMLElement => {
		if (parkingHost) return parkingHost;
		const host = deps.document.createElement("div");
		host.setAttribute("aria-hidden", "true");
		host.setAttribute(PARKING_HOST_ATTR, "");
		host.style.display = "none";
		deps.document.body.appendChild(host);
		parkingHost = host;
		publishE2eSeamIfEnabled();
		return host;
	};

	const publishE2eSeamIfEnabled = () => {
		if (!deps.publishE2eSeam) return;
		const win = deps.document.defaultView as E2eWindow | null;
		if (win?.__ai14allE2eTerminalDebug !== true) return;
		win.__ai14allTerminalRegistry = {
			entries: () => registry.debugEntries(),
			holdAttach: (on) => registry.setAttachHold(on),
		};
	};

	const park = (entry: TerminalEntry) => {
		const element = entry.term.element;
		const host = ensureParkingHost();
		if (element && element.parentElement !== host) host.appendChild(element);
	};

	const cancelMeasurements = (entry: TerminalEntry) => {
		for (const m of entry.measurements) m.cancel();
		entry.measurements.clear();
	};

	const disposeEntry = (entry: TerminalEntry) => {
		entry.disposed = true;
		if (entry.rafId !== null) {
			deps.frames.cancel(entry.rafId);
			entry.rafId = null;
		}
		entry.pending = "";
		entry.watchQueue = [];
		cancelMeasurements(entry);
		entries.delete(entry.sessionId);
		entry.term.dispose();
	};

	const drain = (entry: TerminalEntry) => {
		if (entry.rafId !== null) {
			deps.frames.cancel(entry.rafId);
			entry.rafId = null;
		}
		if (entry.disposed || !entry.pending) return;
		const out = entry.pending;
		entry.pending = "";
		entry.writtenChars += out.length;
		entry.term.write(out);
	};

	const enqueueOutput = (entry: TerminalEntry, data: string) => {
		entry.pending += data;
		if (entry.pending.length >= HARD_CAP_BYTES) {
			drain(entry);
			return;
		}
		if (entry.rafId === null) {
			entry.rafId = deps.frames.request(() => {
				entry.rafId = null;
				drain(entry);
			});
		}
	};

	/** Routes one chunk by the ownership in effect now, before any coalescing. */
	const routeOutput = (entry: TerminalEntry, data: string) => {
		const watch = watchMap.get(entry.sessionId);
		if (watch?.owned) setWatch(entry.sessionId, captureBytes(watch, data));
		else enqueueOutput(entry, data);
	};

	const resolveWatch = (entry: TerminalEntry, baseline: SessionWatch) => {
		entry.watchResolved = true;
		const queue = entry.watchQueue;
		entry.watchQueue = [];
		let state = baseline;
		for (const item of routePending(queue, baseline.owned)) {
			if (item.kind === "write") enqueueOutput(entry, item.data);
			else if (item.kind === "capture") state = captureBytes(state, item.data);
			else state = applyWatchEvent(state, item.ev, now());
		}
		setWatch(entry.sessionId, state);
	};

	const onWatchEvent = (ev: TerminalWatchStateEvent) => {
		const sessionId = ev.sessionId;
		if (released.has(sessionId)) return;
		const entry = entries.get(sessionId);
		if (entry && !entry.watchResolved) {
			entry.watchQueue.push({ kind: "event", ev });
			resolveWatch(entry, resolveBaseline({ kind: "event", ev }, now()));
			return;
		}
		const current = watchMap.get(sessionId);
		if (current && ev.wasPhoneOwned !== current.owned) {
			deps.log("terminal-watch-seed-inconsistent", {
				terminalSessionId: sessionId,
				wasPhoneOwned: ev.wasPhoneOwned,
				owned: current.owned,
			});
		}
		const base = current ?? resolveBaseline({ kind: "event", ev }, now());
		setWatch(sessionId, applyWatchEvent(base, ev, now()));
	};

	const requestWatchSeed = (entry: TerminalEntry) => {
		const onSeed = (seed: TerminalWatchStateEvent | null) => {
			// A seed settling after a live event resolved the entry, or after release, is stale.
			if (entry.disposed || entry.watchResolved) return;
			if (released.has(entry.sessionId)) return;
			resolveWatch(entry, resolveBaseline({ kind: "seed", seed }, now()));
		};
		deps.client.getWatchState(entry.sessionId).then(onSeed, () => onSeed(null));
	};

	const createEntry = (
		sessionId: string,
		createdBy: TerminalEntry["createdBy"],
	): TerminalEntry => {
		const host = ensureParkingHost();
		const { term, fitAddon } = deps.createTerminal();
		const entry: TerminalEntry = {
			sessionId,
			term,
			fitAddon,
			searchAddon: null,
			attachedTo: null,
			container: null,
			held: false,
			measurements: new Set(),
			lastTitle: null,
			pending: "",
			rafId: null,
			disposed: false,
			createdBy,
			writtenChars: 0,
			attachedEver: false,
			measuredEver: false,
			watchResolved: watchMap.has(sessionId),
			watchQueue: [],
		};
		term.open(host);
		term.onData((data) => {
			deps.client.sendInput(sessionId, data).catch(() => {
				// session may have exited — ignore
			});
		});
		term.onTitleChange((title) => {
			entry.lastTitle = title;
		});
		entries.set(sessionId, entry);
		if (!entry.watchResolved) requestWatchSeed(entry);
		return entry;
	};

	const observeContainerResize = (
		container: HTMLElement,
		cb: () => void,
	): (() => void) => {
		const Observer = globalThis.ResizeObserver;
		if (!Observer) return () => {};
		// observe() may deliver an initial callback at the current size; that is
		// not a resize, and re-arming on it would restart polling after every
		// exhaustion. Ignore only same-size callbacks: for a 0×0 container the
		// first callback is the real 0→N resize the deferred poll is waiting on.
		let lastSize = contentBoxSize(container);
		const observer = new Observer((entries) => {
			const rect = entries[entries.length - 1]?.contentRect;
			const size = rect
				? { width: rect.width, height: rect.height }
				: contentBoxSize(container);
			if (size.width === lastSize.width && size.height === lastSize.height) {
				return;
			}
			lastSize = size;
			cb();
		});
		observer.observe(container);
		return () => observer.disconnect();
	};

	const makeHandle = (
		entry: TerminalEntry,
		token: symbol,
		container: HTMLElement,
	): AttachHandle => {
		let deferredLogged = false;
		const handle: AttachHandle = {
			token,
			sessionId: entry.sessionId,
			term: entry.term,
			fitAddon: entry.fitAddon,
			get lastTitle() {
				return entry.lastTitle;
			},
			ensureSearchAddon() {
				if (entry.searchAddon) return entry.searchAddon;
				// Proposed API only on first use keeps idle terminals off xterm's
				// decoration init path (it raced renderer init across many panes).
				entry.term.options.allowProposedApi = true;
				const addon = new SearchAddon();
				entry.term.loadAddon(addon);
				entry.searchAddon = addon;
				return addon;
			},
			whenMeasured(run) {
				if (entry.disposed || entry.attachedTo !== token) return () => {};
				let cancelPoll: (() => void) | null = null;
				const measurement: Measurement = {
					start() {
						cancelPoll = whenMeasured({
							proposeDimensions: () => entry.fitAddon.proposeDimensions(),
							onRender: (cb) => entry.term.onRender(cb),
							observeResize: (cb) => observeContainerResize(container, cb),
							frames: deps.frames,
							onDeferred: () => {
								if (deferredLogged) return;
								deferredLogged = true;
								deps.log("terminal-measure-deferred", {
									terminalSessionId: entry.sessionId,
								});
							},
							run: () => {
								entry.measurements.delete(measurement);
								entry.measuredEver = true;
								run();
							},
						});
					},
					cancel() {
						cancelPoll?.();
						cancelPoll = null;
					},
				};
				entry.measurements.add(measurement);
				if (!entry.held) measurement.start();
				return () => {
					measurement.cancel();
					entry.measurements.delete(measurement);
				};
			},
		};
		return handle;
	};

	const completeAttach = (entry: TerminalEntry) => {
		if (!entry.container || !entry.term.element) return;
		entry.held = false;
		entry.container.appendChild(entry.term.element);
		entry.attachedEver = true;
		for (const m of entry.measurements) m.start();
	};

	const registry: TerminalRegistry = {
		start() {
			ensureParkingHost();
			if (watchSubscribed) return;
			watchSubscribed = true;
			deps.client.onWatchState(onWatchEvent);
		},

		write(sessionId, data) {
			if (released.has(sessionId)) return;
			const entry = entries.get(sessionId) ?? createEntry(sessionId, "write");
			if (!entry.watchResolved) {
				entry.watchQueue.push({ kind: "output", data });
				return;
			}
			routeOutput(entry, data);
		},

		flush(sessionId) {
			const entry = entries.get(sessionId);
			if (!entry || entry.disposed) return Promise.resolve();
			drain(entry);
			return new Promise((resolve) => entry.term.write("", resolve));
		},

		attach(sessionId, container) {
			if (released.has(sessionId)) {
				throw new Error("terminal-registry: session released");
			}
			const entry = entries.get(sessionId) ?? createEntry(sessionId, "attach");
			cancelMeasurements(entry);
			const token = Symbol(sessionId);
			entry.attachedTo = token;
			entry.container = container;
			if (attachHold) {
				entry.held = true;
				park(entry);
				heldQueue.push({ entry, token });
			} else {
				completeAttach(entry);
			}
			return makeHandle(entry, token, container);
		},

		detach(handle) {
			const entry = entries.get(handle.sessionId);
			if (!entry || entry.attachedTo !== handle.token) return;
			cancelMeasurements(entry);
			heldQueue = heldQueue.filter((h) => h.token !== handle.token);
			entry.attachedTo = null;
			entry.container = null;
			entry.held = false;
			park(entry);
			if (released.has(entry.sessionId)) disposeEntry(entry);
		},

		isCurrent(handle) {
			const entry = entries.get(handle.sessionId);
			return !!entry && !entry.disposed && entry.attachedTo === handle.token;
		},

		release(sessionId) {
			released.add(sessionId);
			watchMap.delete(sessionId);
			if (watchViews.delete(sessionId)) {
				for (const listener of watchListeners.get(sessionId) ?? []) listener();
			}
			const entry = entries.get(sessionId);
			if (!entry || entry.attachedTo !== null) return;
			disposeEntry(entry);
		},

		has(sessionId) {
			// Stays true for a released entry that is still attached, until its detach disposes it.
			return entries.has(sessionId);
		},

		debugEntries() {
			return [...entries.values()].map((entry) => ({
				sessionId: entry.sessionId,
				createdBy: entry.createdBy,
				writtenChars: entry.writtenChars,
				parked:
					parkingHost !== null &&
					entry.term.element?.parentElement === parkingHost,
				attachedEver: entry.attachedEver,
				measuredEver: entry.measuredEver,
				attached: entry.attachedTo !== null,
			}));
		},

		stats() {
			const out: TerminalMemoryStat[] = [];
			for (const entry of entries.values()) {
				if (entry.disposed) continue;
				const { buffer, cols } = entry.term;
				const altScreen = buffer.active.type === "alternate";
				out.push({
					sessionId: entry.sessionId,
					rowsHeld:
						buffer.normal.length + (altScreen ? buffer.alternate.length : 0),
					cols,
					altScreen,
					attached: entry.attachedTo !== null,
					released: released.has(entry.sessionId),
				});
			}
			return out;
		},

		isReleased(sessionId) {
			return released.has(sessionId);
		},

		setAttachHold(on) {
			attachHold = on;
			if (on) return;
			const queue = heldQueue;
			heldQueue = [];
			for (const { entry, token } of queue) {
				if (entry.disposed || entry.attachedTo !== token) continue;
				completeAttach(entry);
			}
		},

		getWatch(sessionId) {
			return watchViews.get(sessionId) ?? EMPTY_WATCH_VIEW;
		},

		subscribeWatch(sessionId, listener) {
			let listeners = watchListeners.get(sessionId);
			if (!listeners) {
				listeners = new Set();
				watchListeners.set(sessionId, listeners);
			}
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
				if (
					listeners.size === 0 &&
					watchListeners.get(sessionId) === listeners
				) {
					watchListeners.delete(sessionId);
				}
			};
		},

		readPleatBytes(sessionId) {
			return watchMap.get(sessionId)?.bytes ?? "";
		},

		dismissPleat(sessionId) {
			const watch = watchMap.get(sessionId);
			if (watch) setWatch(sessionId, dismissWatchPleat(watch));
		},
	};

	return registry;
}

/** Content-box size, the same box ResizeObserverEntry.contentRect reports. */
function contentBoxSize(el: HTMLElement): { width: number; height: number } {
	const style = el.ownerDocument.defaultView?.getComputedStyle(el);
	const px = (v: string | undefined) => Number.parseFloat(v ?? "") || 0;
	return {
		width: Math.max(
			0,
			el.clientWidth - px(style?.paddingLeft) - px(style?.paddingRight),
		),
		height: Math.max(
			0,
			el.clientHeight - px(style?.paddingTop) - px(style?.paddingBottom),
		),
	};
}

export function createDefaultTerminal(): {
	term: Terminal;
	fitAddon: FitAddon;
} {
	const term = new Terminal({
		cursorBlink: true,
		scrollback: TERMINAL_SCROLLBACK_ROWS,
		screenReaderMode: true,
		fontFamily: TERMINAL_FONT_FAMILY,
	});
	const fitAddon = new FitAddon();
	term.loadAddon(fitAddon);
	return { term, fitAddon };
}

// Every dep is resolved on use, so importing this module touches no DOM and
// installs no subscription.
export const terminalRegistry: TerminalRegistry = createTerminalRegistry({
	createTerminal: createDefaultTerminal,
	client: terminals,
	get document() {
		return document;
	},
	frames: {
		request: (cb) => requestAnimationFrame(() => cb()),
		cancel: (id) => cancelAnimationFrame(id),
	},
	log: (event, data) => {
		void logRendererShellEvent({ event, windowId: null, data });
	},
	publishE2eSeam: true,
});
