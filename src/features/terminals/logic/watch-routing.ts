import type { TerminalWatchStateEvent } from "../../../../shared/contracts/events";

// Tail cap on the retained watch-byte buffer used to render the pleat
// preview: 2 MiB of UTF-16 code units.
export const WATCH_BYTE_BUFFER_CAP = 2 * 1024 * 1024;

// Pleat geometry floor, mirroring the registry's MIN_FLOOR_COLS/MIN_FLOOR_ROWS
// (services/pty-inspect/pty-subscription-registry.ts) — hardcoded rather than
// imported because the renderer must not pull in main-process modules. A
// `phoneOwned: true` event can carry `cols`/`rows: null` (e.g. an app-blur
// re-assert racing ahead of the first debounce apply), and falling back to 0
// would produce a zero-geometry pleat and a `new Terminal({ cols: 0 })` on
// expand.
const MIN_FLOOR_COLS_FALLBACK = 40;
const MIN_FLOOR_ROWS_FALLBACK = 10;

export type PhoneWatchChipState = {
	label: string | null;
	provider: string | null;
	since: number;
	cols: number | null;
	rows: number | null;
};

export type PhoneWatchPleatState = {
	from: number;
	to: number | null; // null while the watch is still active
	cols: number;
	rows: number;
};

export type SessionWatch = {
	owned: boolean;
	chip: PhoneWatchChipState | null; // non-null exactly while owned
	pleat: PhoneWatchPleatState | null;
	bytes: string;
};

export type PendingItem =
	| { kind: "output"; data: string }
	| { kind: "event"; ev: TerminalWatchStateEvent };

export type RoutedItem =
	| { kind: "write"; data: string }
	| { kind: "capture"; data: string }
	| { kind: "apply"; ev: TerminalWatchStateEvent };

export function initialWatch(): SessionWatch {
	return { owned: false, chip: null, pleat: null, bytes: "" };
}

/**
 * The R2 watch state machine:
 *
 * - `phoneOwned: true` freezes and opens a pleat. A NEW watch (its `since`
 *   differs from the current pleat's `from`) resets the byte buffer; the SAME
 *   watch (a geometry/rotation update, or a re-assert after a grace-period
 *   reclaim) only updates geometry and re-opens the pleat.
 * - `phoneOwned: false` unfreezes and closes the pleat (`to = now`), keeping
 *   the bytes for the preview. A duplicate `ended` (the main process's
 *   grace-fires-after-reclaim path can emit it twice) returns `s` unchanged.
 */
export function applyWatchEvent(
	s: SessionWatch,
	ev: TerminalWatchStateEvent,
	now: number,
): SessionWatch {
	if (ev.phoneOwned) {
		const current = s.pleat;
		const sameWatch = current !== null && current.from === ev.since;
		return {
			owned: true,
			chip: {
				label: ev.label,
				provider: ev.provider,
				since: ev.since,
				cols: ev.cols,
				rows: ev.rows,
			},
			pleat: {
				from: ev.since,
				to: null,
				cols: ev.cols ?? current?.cols ?? MIN_FLOOR_COLS_FALLBACK,
				rows: ev.rows ?? current?.rows ?? MIN_FLOOR_ROWS_FALLBACK,
			},
			bytes: sameWatch ? s.bytes : "",
		};
	}

	const pleatOpen = s.pleat !== null && s.pleat.to === null;
	if (!s.owned && s.chip === null && !pleatOpen) return s;
	return {
		...s,
		owned: false,
		chip: null,
		pleat: pleatOpen && s.pleat ? { ...s.pleat, to: now } : s.pleat,
	};
}

export function captureBytes(s: SessionWatch, data: string): SessionWatch {
	let bytes = s.bytes + data;
	if (bytes.length > WATCH_BYTE_BUFFER_CAP) {
		bytes = bytes.slice(bytes.length - WATCH_BYTE_BUFFER_CAP);
	}
	return { ...s, bytes };
}

export function dismissPleat(s: SessionWatch): SessionWatch {
	return { ...s, pleat: null, bytes: "" };
}

/** Routes each queued chunk by the ownership in effect when it arrived. */
export function routePending(
	items: PendingItem[],
	initialOwned: boolean,
): RoutedItem[] {
	let owned = initialOwned;
	return items.map((item): RoutedItem => {
		if (item.kind === "event") {
			owned = item.ev.phoneOwned;
			return { kind: "apply", ev: item.ev };
		}
		return { kind: owned ? "capture" : "write", data: item.data };
	});
}

/**
 * The watch state before any queued item is routed. From a first live event
 * it is the state *before* that event (rebuilt from `wasPhoneOwned` and the
 * event's watch metadata); the event itself is applied later, in queue order.
 */
export function resolveBaseline(
	first:
		| { kind: "event"; ev: TerminalWatchStateEvent }
		| { kind: "seed"; seed: TerminalWatchStateEvent | null },
	now: number,
): SessionWatch {
	if (first.kind === "seed") {
		return first.seed
			? applyWatchEvent(initialWatch(), first.seed, now)
			: initialWatch();
	}
	if (!first.ev.wasPhoneOwned) return initialWatch();
	return applyWatchEvent(
		initialWatch(),
		{ ...first.ev, phoneOwned: true },
		now,
	);
}
