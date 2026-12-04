import {
	CODEX_SAME_WINDOW_TOLERANCE_MS,
	type LimitGauge,
} from "../../../../shared/models/usage.js";

export type CodexWindow = "fiveHour" | "weekly";

export type CodexBadge =
	| { window: CodexWindow; kind: "warning"; resetsAtMs: number }
	| {
			window: CodexWindow;
			kind: "limit";
			resetsAtMs: number;
			acknowledged: boolean;
	  }
	| { window: CodexWindow; kind: "reset"; resetAtMs: number };

interface WindowTrack {
	percent: number;
	resetsAtMs: number;
	// Seen at >=100% while running: its reset is worth announcing.
	observedLimit: boolean;
	// Timer already ran the reset; same-window re-emits are stale.
	expired: boolean;
}

interface WindowSlot {
	track: WindowTrack | null;
	badge: CodexBadge | null;
}

export interface CodexAlertState {
	enabled: boolean;
	fiveHour: WindowSlot;
	weekly: WindowSlot;
}

export type CodexAlertAction =
	| { type: "reading"; gauge: LimitGauge | null; nowMs: number }
	| { type: "tick"; nowMs: number }
	| { type: "setEnabled"; enabled: boolean }
	| { type: "acknowledge"; window: CodexWindow }
	| { type: "dismiss"; window: CodexWindow };

interface WindowReading {
	percent: number;
	resetsAtMs: number;
}

const EMPTY_SLOT: WindowSlot = { track: null, badge: null };

export function initialCodexAlertState(enabled: boolean): CodexAlertState {
	return { enabled, fiveHour: EMPTY_SLOT, weekly: EMPTY_SLOT };
}

function level(percent: number): 0 | 1 | 2 {
	return percent >= 100 ? 2 : percent >= 80 ? 1 : 0;
}

function isLimit(badge: CodexBadge | null): boolean {
	return badge?.kind === "limit";
}

function readWindow(
	gauge: LimitGauge | null,
	window: CodexWindow,
): WindowReading | null {
	const w = gauge?.[window];
	if (!w || w.resetsAtMs === null || w.resetsAtMs <= 0) return null;
	return { percent: w.percent, resetsAtMs: w.resetsAtMs };
}

function crossing(
	badge: CodexBadge | null,
	window: CodexWindow,
	prevPercent: number,
	r: WindowReading,
): CodexBadge | null {
	const next = level(r.percent);
	if (next <= level(prevPercent)) return badge;
	return next === 2
		? { window, kind: "limit", resetsAtMs: r.resetsAtMs, acknowledged: false }
		: { window, kind: "warning", resetsAtMs: r.resetsAtMs };
}

function resetBadge(slot: WindowSlot, window: CodexWindow): CodexBadge | null {
	const { track, badge } = slot;
	if (track?.observedLimit)
		return { window, kind: "reset", resetAtMs: track.resetsAtMs };
	return badge?.kind === "reset" ? badge : null;
}

// A window whose reset is already due (e.g. a persisted reading replayed at
// launch) starts expired: its limit and reset are stale, not worth announcing.
function newTrack(r: WindowReading, nowMs: number): WindowTrack {
	const due = nowMs >= r.resetsAtMs;
	return {
		percent: r.percent,
		resetsAtMs: r.resetsAtMs,
		observedLimit: !due && r.percent >= 100,
		expired: due,
	};
}

function applyReading(
	slot: WindowSlot,
	window: CodexWindow,
	r: WindowReading | null,
	nowMs: number,
): WindowSlot {
	if (!r) return slot;
	const { track } = slot;
	if (!track) return { track: newTrack(r, nowMs), badge: slot.badge };
	const r0 = track.resetsAtMs;
	if (Math.abs(r.resetsAtMs - r0) <= CODEX_SAME_WINDOW_TOLERANCE_MS) {
		if (track.expired) return slot;
		// Follow the reported deadline so the badge and the reset timer agree.
		const held = slot.badge;
		const badge =
			held && held.kind !== "reset"
				? { ...held, resetsAtMs: r.resetsAtMs }
				: held;
		return {
			track: {
				...track,
				percent: Math.max(track.percent, r.percent),
				resetsAtMs: r.resetsAtMs,
				observedLimit: track.observedLimit || r.percent >= 100,
			},
			badge: crossing(badge, window, track.percent, r),
		};
	}
	if (r.resetsAtMs < r0) return slot;
	const afterReset = track.expired ? slot.badge : resetBadge(slot, window);
	const next = newTrack(r, nowMs);
	return {
		track: next,
		badge: next.expired ? afterReset : crossing(afterReset, window, 0, r),
	};
}

function applyTick(
	slot: WindowSlot,
	window: CodexWindow,
	nowMs: number,
): WindowSlot {
	const { track } = slot;
	if (!track || track.expired || nowMs < track.resetsAtMs) return slot;
	return {
		track: { ...track, expired: true },
		badge: resetBadge(slot, window),
	};
}

// After a weekly limit clears, 5h restarts silently from what is known now; a
// 5h reset that already elapsed during suppression is never replayed.
function rebaseline(
	track: WindowTrack | null,
	r: WindowReading | null,
	nowMs: number,
): WindowSlot {
	const base = r ? newTrack(r, nowMs) : track && { ...track };
	if (!base) return EMPTY_SLOT;
	base.observedLimit = base.percent >= 100;
	base.expired = false;
	if (nowMs >= base.resetsAtMs) {
		base.expired = true;
		base.observedLimit = false;
	}
	return { track: base, badge: null };
}

function applyTimed(
	s: CodexAlertState,
	step: (slot: WindowSlot, window: CodexWindow) => WindowSlot,
	fiveHourReading: WindowReading | null,
	nowMs: number,
): CodexAlertState {
	const weeklyBefore = isLimit(s.weekly.badge);
	const weekly = step(s.weekly, "weekly");
	const suppressed = isLimit(weekly.badge);
	const unblocked = weeklyBefore && !suppressed;
	let fiveHour: WindowSlot;
	if (unblocked) {
		fiveHour = rebaseline(s.fiveHour.track, fiveHourReading, nowMs);
	} else {
		fiveHour = step(s.fiveHour, "fiveHour");
		if (suppressed)
			fiveHour = {
				track: fiveHour.track && { ...fiveHour.track, observedLimit: false },
				badge: null,
			};
	}
	return { ...s, weekly, fiveHour };
}

function updateBadge(
	s: CodexAlertState,
	window: CodexWindow,
	fn: (badge: CodexBadge) => CodexBadge | null,
): CodexAlertState {
	const slot = s[window];
	if (!slot.badge) return s;
	const badge = fn(slot.badge);
	if (badge === slot.badge) return s;
	return { ...s, [window]: { ...slot, badge } };
}

export function reduceCodexAlerts(
	s: CodexAlertState,
	a: CodexAlertAction,
): CodexAlertState {
	if (a.type === "setEnabled")
		return a.enabled === s.enabled ? s : initialCodexAlertState(a.enabled);
	if (!s.enabled) return s;
	switch (a.type) {
		case "reading": {
			if (!a.gauge) return s;
			const gauge = a.gauge;
			const fiveHourReading = readWindow(gauge, "fiveHour");
			return applyTimed(
				s,
				(slot, window) =>
					applyReading(
						slot,
						window,
						window === "fiveHour" ? fiveHourReading : readWindow(gauge, window),
						a.nowMs,
					),
				fiveHourReading,
				a.nowMs,
			);
		}
		case "tick":
			return applyTimed(
				s,
				(slot, window) => applyTick(slot, window, a.nowMs),
				null,
				a.nowMs,
			);
		case "acknowledge":
			return updateBadge(s, a.window, (b) =>
				b.kind === "limit" && !b.acknowledged
					? { ...b, acknowledged: true }
					: b,
			);
		case "dismiss":
			return updateBadge(s, a.window, (b) => (b.kind === "limit" ? b : null));
	}
}

export function selectCodexBadges(s: CodexAlertState): CodexBadge[] {
	if (!s.enabled) return [];
	return [s.fiveHour.badge, s.weekly.badge].filter(
		(b): b is CodexBadge => b !== null,
	);
}

export function selectRingLevel(
	s: CodexAlertState,
): "warning" | "danger" | null {
	const badges = selectCodexBadges(s);
	if (badges.some((b) => b.kind === "limit" && !b.acknowledged))
		return "danger";
	if (badges.some((b) => b.kind === "warning")) return "warning";
	return null;
}

export function nextResetDueMs(s: CodexAlertState): number | null {
	if (!s.enabled) return null;
	const due = [s.fiveHour.track, s.weekly.track]
		.filter((t): t is WindowTrack => t !== null && !t.expired)
		.map((t) => t.resetsAtMs);
	return due.length ? Math.min(...due) : null;
}
