import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	LimitGauge,
	UsageSnapshot,
} from "../../../../shared/models/usage";
import { useCodexLimitAlerts } from "../../../../src/features/telemetry/hooks/use-codex-limit-alerts";

const T = 1_800_000_000_000;
const H = 3_600_000;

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

function snap(g: LimitGauge | null): UsageSnapshot {
	return { codexLimits: g } as UsageSnapshot;
}

// Each timer fire re-renders before the next one is scheduled, so advance in
// separate act() steps.
function advance(ms: number, step = 60_000): void {
	for (let left = ms; left > 0; left -= step) {
		act(() => {
			vi.advanceTimersByTime(Math.min(step, left));
		});
	}
}

function setup(initial: UsageSnapshot | null, enabled = true) {
	return renderHook(
		({ s, e }: { s: UsageSnapshot | null; e: boolean }) =>
			useCodexLimitAlerts(s, e),
		{ initialProps: { s: initial, e: enabled } },
	);
}

describe("useCodexLimitAlerts", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(T);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("crossing after baseline produces a warning and ring", () => {
		const { result, rerender } = setup(snap(gauge(50, T + H)));
		expect(result.current.badges).toEqual([]);
		rerender({ s: snap(gauge(85, T + H)), e: true });
		expect(result.current.badges[0]?.kind).toBe("warning");
		expect(result.current.ring).toBe("warning");
	});

	it("reset fires from the timer without a new snapshot", () => {
		const { result, rerender } = setup(snap(gauge(50, T + H)));
		rerender({ s: snap(gauge(100, T + H)), e: true });
		expect(result.current.badges[0]?.kind).toBe("limit");
		advance(H);
		expect(result.current.badges[0]?.kind).toBe("reset");
		const before = result.current.nowMs;
		advance(12 * 60_000);
		expect(result.current.nowMs - before).toBeGreaterThanOrEqual(12 * 60_000);
	});

	it("telemetry off clears badges and never fires the reset timer", () => {
		const s100 = snap(gauge(100, T + H));
		const { result, rerender } = setup(snap(gauge(50, T + H)));
		rerender({ s: s100, e: true });
		expect(result.current.badges).toHaveLength(1);
		rerender({ s: s100, e: false });
		expect(result.current.badges).toEqual([]);
		expect(result.current.ring).toBeNull();
		expect(vi.getTimerCount()).toBe(0);
		advance(2 * H);
		expect(result.current.badges).toEqual([]);
		rerender({ s: s100, e: true });
		expect(result.current.badges).toEqual([]);
		// Later-window 85%: silent as a fresh baseline, a crossing if the
		// cached s100 had been consumed on re-enable.
		rerender({ s: snap(gauge(85, T + 8 * H)), e: true });
		expect(result.current.badges).toEqual([]);
		rerender({ s: snap(gauge(100, T + 8 * H)), e: true });
		expect(result.current.badges[0]?.kind).toBe("limit");
		rerender({ s: s100, e: false });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("reset-only state keeps a bounded 60 s clock", () => {
		const { result, rerender } = setup(snap(gauge(50, T + H, 0, null)));
		rerender({ s: snap(gauge(100, T + H, 0, null)), e: true });
		advance(H);
		expect(result.current.badges[0]?.kind).toBe("reset");
		for (let i = 0; i < 3; i++) {
			const before = result.current.nowMs;
			act(() => {
				vi.advanceTimersByTime(60_000);
			});
			expect(result.current.nowMs - before).toBe(60_000);
			expect(vi.getTimerCount()).toBe(1);
		}
		act(() => result.current.dismiss("fiveHour"));
		expect(vi.getTimerCount()).toBe(0);
	});

	it("acknowledge and dismiss route to the reducer", () => {
		const { result, rerender } = setup(snap(gauge(50, T + H)));
		rerender({ s: snap(gauge(100, T + H)), e: true });
		expect(result.current.ring).toBe("danger");
		act(() => result.current.acknowledge("fiveHour"));
		expect(result.current.ring).toBeNull();
		expect(result.current.badges).toHaveLength(1);
		rerender({ s: snap(gauge(85, T + 2 * H)), e: true });
		rerender({ s: snap(gauge(50, T + 2 * H)), e: true });
		rerender({ s: snap(gauge(85, T + 2 * H)), e: true });
		act(() => result.current.dismiss("fiveHour"));
		expect(result.current.badges.every((b) => b.kind !== "warning")).toBe(true);
	});
});
