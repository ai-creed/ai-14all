import { describe, expect, it } from "vitest";
import type { LimitGauge } from "../../../../shared/models/usage";
import {
	initialCodexAlertState,
	nextResetDueMs,
	reduceCodexAlerts,
	selectCodexBadges,
	selectRingLevel,
	type CodexAlertAction,
	type CodexAlertState,
} from "../../../../src/features/telemetry/logic/codex-limit-alerts";

const T = 1_800_000_000_000;
const H = 3_600_000;
const D = 24 * H;

function gauge(
	fivePct: number,
	fiveReset: number | null,
	weekPct = 0,
	weekReset: number | null = null,
): LimitGauge {
	return {
		provider: "codex",
		fiveHour: { percent: fivePct, resetsAtMs: fiveReset },
		weekly: {
			percent: weekPct,
			resetsAtMs: weekReset,
			used: null,
			budget: null,
		},
	};
}

function reading(g: LimitGauge | null, nowMs = T): CodexAlertAction {
	return { type: "reading", gauge: g, nowMs };
}

function tick(nowMs: number): CodexAlertAction {
	return { type: "tick", nowMs };
}

function run(
	actions: CodexAlertAction[],
	from: CodexAlertState = initialCodexAlertState(true),
): CodexAlertState {
	return actions.reduce(reduceCodexAlerts, from);
}

describe("codex limit alerts", () => {
	it("first gauge is the baseline", () => {
		const s = run([reading(gauge(95, T + H, 100, T + 48 * H))]);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
	});

	it("5h crosses 80 → warning", () => {
		const s = run([reading(gauge(50, T + H)), reading(gauge(85, T + H))]);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "fiveHour", kind: "warning", resetsAtMs: T + H },
		]);
		expect(selectRingLevel(s)).toBe("warning");
	});

	it("warning replaced by limit; limit not dismissible; acknowledge stops ring", () => {
		let s = run([
			reading(gauge(50, T + H)),
			reading(gauge(85, T + H)),
			reading(gauge(100, T + H)),
		]);
		const limit = {
			window: "fiveHour",
			kind: "limit",
			resetsAtMs: T + H,
			acknowledged: false,
		};
		expect(selectCodexBadges(s)).toEqual([limit]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([{ type: "dismiss", window: "fiveHour" }], s);
		expect(selectCodexBadges(s)).toEqual([limit]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([{ type: "acknowledge", window: "fiveHour" }], s);
		expect(selectCodexBadges(s)).toEqual([{ ...limit, acknowledged: true }]);
		expect(selectRingLevel(s)).toBeNull();
	});

	it("weekly crosses 80 and 100", () => {
		const W = T + 48 * H;
		let s = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(50, T + H, 85, W)),
		]);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "warning", resetsAtMs: W },
		]);
		expect(selectRingLevel(s)).toBe("warning");
		s = run([reading(gauge(50, T + H, 100, W))], s);
		const limit = {
			window: "weekly",
			kind: "limit",
			resetsAtMs: W,
			acknowledged: false,
		};
		expect(selectCodexBadges(s)).toEqual([limit]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([{ type: "dismiss", window: "weekly" }], s);
		expect(selectCodexBadges(s)).toEqual([limit]);
		s = run([{ type: "acknowledge", window: "weekly" }], s);
		expect(selectCodexBadges(s)).toEqual([{ ...limit, acknowledged: true }]);
		expect(selectRingLevel(s)).toBeNull();
		// Both windows badged: fiveHour first, then weekly.
		s = run([reading(gauge(85, T + H, 100, W))], s);
		expect(selectCodexBadges(s)).toEqual([{ ...limit, acknowledged: true }]);
		const both = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(85, T + H, 85, W)),
		]);
		expect(selectCodexBadges(both)).toEqual([
			{ window: "fiveHour", kind: "warning", resetsAtMs: T + H },
			{ window: "weekly", kind: "warning", resetsAtMs: W },
		]);
		expect(selectRingLevel(both)).toBe("warning");
	});

	it("timer reset after limit → reset badge", () => {
		let s = run([
			reading(gauge(50, T + H)),
			reading(gauge(100, T + H)),
			tick(T + H),
		]);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "fiveHour", kind: "reset", resetAtMs: T + H },
		]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([{ type: "dismiss", window: "fiveHour" }], s);
		expect(selectCodexBadges(s)).toEqual([]);
	});

	it("timer reset removes a warning without a reset badge", () => {
		const s = run([
			reading(gauge(50, T + H)),
			reading(gauge(85, T + H)),
			tick(T + H + 1),
		]);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
	});

	it("later-window reading resets and compares against 0", () => {
		const a = run([
			reading(gauge(50, T + H)),
			reading(gauge(100, T + H)),
			reading(gauge(10, T + 6 * H)),
		]);
		expect(selectCodexBadges(a)).toEqual([
			{ window: "fiveHour", kind: "reset", resetAtMs: T + H },
		]);
		expect(selectRingLevel(a)).toBeNull();
		const b = run([
			reading(gauge(50, T + H)),
			reading(gauge(100, T + H)),
			reading(gauge(85, T + 6 * H)),
		]);
		expect(selectCodexBadges(b)).toEqual([
			{ window: "fiveHour", kind: "warning", resetsAtMs: T + 6 * H },
		]);
		expect(selectRingLevel(b)).toBe("warning");
	});

	it("limit held at launch still yields a reset badge", () => {
		let s = run([reading(gauge(100, T + H))]);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([tick(T + H)], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "fiveHour", kind: "reset", resetAtMs: T + H },
		]);
		expect(selectRingLevel(s)).toBeNull();
	});

	it("baseline whose window already reset creates no reset badge", () => {
		let s = run([reading(gauge(100, T - 14 * H))]);
		s = run([tick(T)], s);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		let w = run([reading(gauge(0, T + H, 100, T - 2 * D))]);
		w = run([tick(T)], w);
		expect(selectCodexBadges(w)).toEqual([]);
		expect(selectRingLevel(w)).toBeNull();
		const reenabled = run([
			{ type: "setEnabled", enabled: false },
			{ type: "setEnabled", enabled: true },
			reading(gauge(100, T - 14 * H, 100, T - 2 * D)),
			tick(T),
		]);
		expect(selectCodexBadges(reenabled)).toEqual([]);
	});

	it("later-window reading already past due creates no crossing", () => {
		const s = run([
			reading(gauge(50, T - 6 * H), T - 7 * H),
			reading(gauge(85, T - H), T),
		]);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		const limit = run([
			reading(gauge(50, T - 6 * H), T - 7 * H),
			reading(gauge(100, T - H), T),
			tick(T),
		]);
		expect(selectCodexBadges(limit)).toEqual([]);
		expect(selectRingLevel(limit)).toBeNull();
	});

	it("nextResetDueMs ignores windows that already reset", () => {
		const s = run([reading(gauge(100, T - 14 * H, 50, T + 48 * H))]);
		expect(nextResetDueMs(s)).toBe(T + 48 * H);
		const later = run([
			reading(gauge(50, T - 6 * H, 0, null), T - 7 * H),
			reading(gauge(85, T - H, 0, null), T),
		]);
		expect(nextResetDueMs(later)).toBeNull();
	});

	it("stale same-window reading after timer reset creates nothing", () => {
		const resetBadge = { window: "fiveHour", kind: "reset", resetAtMs: T + H };
		let s = run([
			reading(gauge(50, T + H)),
			reading(gauge(100, T + H)),
			tick(T + H + 1),
			reading(gauge(100, T + H + 5_000), T + H + 2),
		]);
		expect(selectCodexBadges(s)).toEqual([resetBadge]);
		expect(selectRingLevel(s)).toBeNull();
		s = run(
			[
				{ type: "dismiss", window: "fiveHour" },
				reading(gauge(100, T + H + 5_000), T + H + 3),
			],
			s,
		);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
	});

	it("weekly limit supersedes 5h", () => {
		const W = T + 48 * H;
		const weeklyLimit = {
			window: "weekly",
			kind: "limit",
			resetsAtMs: W,
			acknowledged: false,
		};
		let s = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(85, T + H, 50, W)),
		]);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "fiveHour", kind: "warning", resetsAtMs: T + H },
		]);
		s = run([reading(gauge(85, T + H, 100, W))], s);
		expect(selectCodexBadges(s)).toEqual([weeklyLimit]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([reading(gauge(100, T + H, 100, W))], s);
		expect(selectCodexBadges(s)).toEqual([weeklyLimit]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([{ type: "acknowledge", window: "weekly" }], s);
		expect(selectCodexBadges(s)).toEqual([
			{ ...weeklyLimit, acknowledged: true },
		]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([tick(W)], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "reset", resetAtMs: W },
		]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([reading(gauge(100, T + H + 5_000, 0, null), W + 1)], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "reset", resetAtMs: W },
		]);
		expect(selectRingLevel(s)).toBeNull();
	});

	it("weekly unblock re-baselines 5h from the current reading", () => {
		const W = T + 48 * H;
		const W2 = W + 7 * D;
		let s = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(50, T + H, 100, W)),
		]);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "limit", resetsAtMs: W, acknowledged: false },
		]);
		s = run([reading(gauge(100, T + H, 100, W))], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "limit", resetsAtMs: W, acknowledged: false },
		]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([reading(gauge(100, T + H, 10, W2))], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "reset", resetAtMs: W },
		]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([tick(T + H)], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "fiveHour", kind: "reset", resetAtMs: T + H },
			{ window: "weekly", kind: "reset", resetAtMs: W },
		]);
		expect(selectRingLevel(s)).toBeNull();
	});

	it("5h reset elapsed during weekly suppression is never replayed", () => {
		const W = T + 48 * H;
		const W2 = W + 7 * D;
		const weeklyReset = { window: "weekly", kind: "reset", resetAtMs: W };
		let s = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(100, T + H, 100, W)),
		]);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "limit", resetsAtMs: W, acknowledged: false },
		]);
		s = run([tick(T + 2 * H)], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "weekly", kind: "limit", resetsAtMs: W, acknowledged: false },
		]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([reading(gauge(100, T + H, 10, W2), W)], s);
		expect(selectCodexBadges(s)).toEqual([weeklyReset]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([tick(W), reading(gauge(100, T + H, 10, W2), W + 60_000)], s);
		expect(selectCodexBadges(s)).toEqual([weeklyReset]);
		expect(selectRingLevel(s)).toBeNull();
		expect(nextResetDueMs(s)).toBe(W2);
	});

	it("weekly unblock does not emit a simultaneous 5h crossing", () => {
		const W = T + 48 * H;
		const W2 = W + 7 * D;
		const weeklyReset = { window: "weekly", kind: "reset", resetAtMs: W };
		let s = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(50, T + H, 100, W)),
			reading(gauge(85, T + H, 10, W2)),
		]);
		expect(selectCodexBadges(s)).toEqual([weeklyReset]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([reading(gauge(85, T + H, 10, W2))], s);
		expect(selectCodexBadges(s)).toEqual([weeklyReset]);
		expect(selectRingLevel(s)).toBeNull();
		s = run([reading(gauge(100, T + H, 10, W2))], s);
		expect(selectCodexBadges(s)).toEqual([
			{
				window: "fiveHour",
				kind: "limit",
				resetsAtMs: T + H,
				acknowledged: false,
			},
			weeklyReset,
		]);
		expect(selectRingLevel(s)).toBe("danger");
	});

	it("weekly 80 does not suppress 5h", () => {
		const W = T + 48 * H;
		let s = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(50, T + H, 85, W)),
			reading(gauge(100, T + H, 85, W)),
		]);
		expect(selectCodexBadges(s)).toEqual([
			{
				window: "fiveHour",
				kind: "limit",
				resetsAtMs: T + H,
				acknowledged: false,
			},
			{ window: "weekly", kind: "warning", resetsAtMs: W },
		]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([{ type: "acknowledge", window: "fiveHour" }], s);
		expect(selectRingLevel(s)).toBe("warning");
	});

	it("null gauge and null window are no information", () => {
		const W = T + 48 * H;
		const base = run([
			reading(gauge(50, T + H, 50, W)),
			reading(gauge(85, T + H, 50, W)),
		]);
		const badges = selectCodexBadges(base);
		const due = nextResetDueMs(base);
		expect(due).toBe(T + H);
		const s = run(
			[
				reading(null),
				tick(T + 1),
				reading(gauge(0, null, 0, null)),
				reading(null, T + 2),
				tick(T + 3),
			],
			base,
		);
		expect(s).toEqual(base);
		expect(selectCodexBadges(s)).toEqual(badges);
		expect(selectRingLevel(s)).toBe("warning");
		expect(nextResetDueMs(s)).toBe(due);
	});

	it("non-positive resetsAtMs is unknown", () => {
		let s = run([reading(gauge(100, 0))]);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		expect(nextResetDueMs(s)).toBeNull();
		s = run([reading(gauge(100, T + H))], s);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		expect(nextResetDueMs(s)).toBe(T + H);
	});

	it("older-window reading is ignored", () => {
		const s = run([reading(gauge(50, T + 6 * H)), reading(gauge(100, T + H))]);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		expect(nextResetDueMs(s)).toBe(T + 6 * H);
	});

	it("jitter tolerance is inclusive at 10 minutes", () => {
		const same = run([
			reading(gauge(85, T + H)),
			reading(gauge(85, T + H + 600_000)),
		]);
		expect(selectCodexBadges(same)).toEqual([]);
		expect(selectRingLevel(same)).toBeNull();
		const next = run([
			reading(gauge(85, T + H)),
			reading(gauge(85, T + H + 600_001)),
		]);
		expect(selectCodexBadges(next)).toEqual([
			{ window: "fiveHour", kind: "warning", resetsAtMs: T + H + 600_001 },
		]);
		expect(selectRingLevel(next)).toBe("warning");
	});

	it("same-window jitter moves the reset deadline to the accepted reading", () => {
		const later = T + H + 600_000;
		let s = run([reading(gauge(50, T + H)), reading(gauge(100, later))]);
		expect(selectCodexBadges(s)).toEqual([
			{
				window: "fiveHour",
				kind: "limit",
				resetsAtMs: later,
				acknowledged: false,
			},
		]);
		expect(nextResetDueMs(s)).toBe(later);
		s = run([tick(T + H)], s);
		expect(selectCodexBadges(s)[0]?.kind).toBe("limit");
		expect(selectRingLevel(s)).toBe("danger");
		s = run([tick(later)], s);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "fiveHour", kind: "reset", resetAtMs: later },
		]);
	});

	it("same-window jitter without a crossing updates the shown deadline", () => {
		const later = T + H + 300_000;
		const s = run([
			reading(gauge(50, T + H)),
			reading(gauge(85, T + H)),
			reading(gauge(90, later)),
		]);
		expect(selectCodexBadges(s)).toEqual([
			{ window: "fiveHour", kind: "warning", resetsAtMs: later },
		]);
		expect(nextResetDueMs(s)).toBe(later);
	});

	it("disabled state ignores readings and ticks", () => {
		let s = run([reading(gauge(50, T + H)), reading(gauge(100, T + H))]);
		expect(selectRingLevel(s)).toBe("danger");
		s = run([{ type: "setEnabled", enabled: false }], s);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		expect(nextResetDueMs(s)).toBeNull();
		s = run([tick(T + H + 1)], s);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		s = run(
			[{ type: "setEnabled", enabled: true }, reading(gauge(100, T + H))],
			s,
		);
		expect(selectCodexBadges(s)).toEqual([]);
		expect(selectRingLevel(s)).toBeNull();
		expect(nextResetDueMs(s)).toBe(T + H);
	});
});
