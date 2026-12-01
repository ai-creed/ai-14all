import { describe, expect, it } from "vitest";
import type { SampleTotals } from "../../../../services/insights/memory/totals.js";
import {
	createWindowAccumulator,
	fitTrend,
	lateSampleWindow,
	mergeLateSample,
	trendInputs,
	type WindowInput,
} from "../../../../services/insights/memory/trend-windows.js";
import type { AppMemoryWindow } from "../../../../services/insights/memory/memory-payloads.js";

const MB = 1024 * 1024;
const T0 = 1_700_000_000_000;

function input(
	i: number,
	over: Partial<WindowInput> & {
		heapMB?: number;
		rendererHeapMB?: number | null;
	} = {},
): WindowInput {
	const { heapMB = 100, rendererHeapMB = 200, ...rest } = over;
	const totals: SampleTotals = {
		main: 0,
		renderer: null,
		insightsWindow: null,
		gpu: null,
		helpers: { bytes: 0, measured: true },
		terminalsEst: 0,
		terminalsEstBySide: { renderer: i * 10, main: i },
		total: 0,
		ruleTotal: 1000 + i,
		notAttributed: 5000 - i,
		mainHeap: heapMB * MB,
		rendererHeap: rendererHeapMB === null ? null : rendererHeapMB * MB,
	};
	return {
		ts: T0 + i * 30_000,
		awakeMs: i * 30_000,
		gap: false,
		totals,
		rendererStale: rendererHeapMB === null,
		...rest,
	};
}

describe("window accumulator", () => {
	it("closes one full window of 20 samples with the minimum heap", () => {
		const acc = createWindowAccumulator("run", 0);
		const closed: AppMemoryWindow[] = [];
		for (let i = 0; i < 21; i++) {
			closed.push(...acc.add(input(i, { heapMB: i === 7 ? 90 : 100 + i })));
		}
		expect(closed).toHaveLength(1);
		const w = closed[0]!;
		expect(w).toMatchObject({
			v: 1,
			windowIndex: 0,
			awakeStart: 0,
			awakeEnd: 600_000,
			samples: 20,
			sampledMs: 600_000,
			partial: false,
			tsStart: T0,
			tsEnd: T0 + 19 * 30_000,
			lastSampleTs: T0 + 19 * 30_000,
		});
		expect(w.sampleTs).toHaveLength(20);
		expect(w.main).toEqual({
			heapUsedMin: 90 * MB,
			terminalsEstLast: 19,
		});
		expect(w.renderer).toEqual({
			heapUsedMin: 200 * MB,
			terminalsEstLast: 190,
		});
		expect(w.notAttributedMin).toBe(5000 - 19);
		expect(w.ruleTotalMean).toBeCloseTo(1000 + 9.5);
		expect(acc.nextIndex()).toBe(1);
	});

	it("closes a partial window at a gap before adding the new sample", () => {
		const acc = createWindowAccumulator("run", 3);
		for (let i = 0; i < 4; i++) acc.add(input(i));
		const closed = acc.add(input(10, { gap: true }));
		expect(closed).toHaveLength(1);
		expect(closed[0]).toMatchObject({
			windowIndex: 3,
			partial: true,
			samples: 4,
			awakeStart: 0,
			awakeEnd: 90_000,
		});
		expect(acc.nextIndex()).toBe(4);
		const next = acc.closeOnSuspend();
		expect(next).toMatchObject({ windowIndex: 4, samples: 1, partial: true });
		expect(acc.closeOnSuspend()).toBeNull();
	});

	it("has a null renderer side when stale for every sample", () => {
		const acc = createWindowAccumulator("run", 0);
		acc.add(input(0, { rendererHeapMB: null }));
		acc.add(input(1, { rendererHeapMB: null }));
		expect(acc.closeOnSuspend()?.renderer).toBeNull();
	});

	it("reopens from recovered samples and merges late samples into the in-progress window", () => {
		const acc = createWindowAccumulator("run", 5);
		acc.reopen([input(0), input(2)]);
		expect(acc.mergeLate(input(1, { heapMB: 70 }))).toBe("in-progress");
		expect(acc.mergeLate(input(1, { heapMB: 70 }))).toBe("in-progress");
		expect(acc.mergeLate(input(50))).toBe("outside");
		const w = acc.closeOnSuspend()!;
		expect(w.samples).toBe(3);
		expect(w.main.heapUsedMin).toBe(70 * MB);
		expect(w.sampleTs).toEqual([T0, T0 + 30_000, T0 + 60_000]);
	});
});

describe("late sample merge", () => {
	function closedWindow(): AppMemoryWindow {
		const acc = createWindowAccumulator("run", 0);
		for (let i = 0; i < 20; i++) acc.add(input(i));
		return acc.closeOnSuspend()!;
	}

	it("lowers the minimum, counts the sample once, keeps terminalsEstLast", () => {
		const w = closedWindow();
		const late = input(5, { heapMB: 80, ts: w.tsStart + 1 });
		const merged = mergeLateSample(w, late)!;
		expect(merged.main.heapUsedMin).toBe(80 * MB);
		expect(merged.samples).toBe(w.samples + 1);
		expect(merged.sampledMs).toBe(w.sampledMs + 30_000);
		expect(merged.sampleTs).toContain(late.ts);
		expect(merged.main.terminalsEstLast).toBe(w.main.terminalsEstLast);
		expect(merged.lastSampleTs).toBe(w.lastSampleTs);
		expect(mergeLateSample(merged, late)).toBeNull();
	});

	it("changes the 36-window fit once, never on duplicates", () => {
		const windows: AppMemoryWindow[] = [];
		for (let k = 0; k < 36; k++) {
			const acc = createWindowAccumulator("run", k);
			for (let i = 0; i < 20; i++) {
				const n = k * 20 + i;
				acc.add(input(n, { heapMB: 100 + k }));
			}
			windows.push(acc.closeOnSuspend()!);
		}
		const now = 36 * 600_000;
		const fit = () =>
			fitTrend(trendInputs(windows, now, "mainHeap"))!.slopeMBPerH;
		const before = fit();
		const late = input(0, { heapMB: 10, ts: windows[35]!.tsStart + 1 });
		const merged = mergeLateSample(windows[35]!, late)!;
		windows[35] = merged;
		const after = fit();
		expect(after).not.toBe(before);
		expect(mergeLateSample(windows[35]!, late)).toBeNull();
		expect(fit()).toBe(after);
	});

	it("lateSampleWindow forms a one-sample partial window", () => {
		const w = lateSampleWindow(input(3), 9);
		expect(w).toMatchObject({
			windowIndex: 9,
			samples: 1,
			partial: true,
			sampleTs: [T0 + 90_000],
			awakeStart: 90_000,
			awakeEnd: 90_000,
			sampledMs: 30_000,
		});
	});
});

describe("fitTrend", () => {
	it("fits y = 2x + 100 exactly", () => {
		const pts = [0, 1, 2, 3].map((x) => ({ xHours: x, yMB: 2 * x + 100 }));
		const fit = fitTrend(pts)!;
		expect(fit.slopeMBPerH).toBeCloseTo(2);
		expect(fit.r2).toBeCloseTo(1);
		expect(fit.n).toBe(4);
	});

	it("returns null for fewer than two points", () => {
		expect(fitTrend([])).toBeNull();
		expect(fitTrend([{ xHours: 1, yMB: 1 }])).toBeNull();
	});

	it("distinguishes window minima that 30-min aggregates cannot (companion case)", () => {
		const fitOf = (pairs: Array<[number, number]>) => {
			const windows: AppMemoryWindow[] = [];
			const acc = createWindowAccumulator("run", 0);
			pairs.forEach((pair, k) => {
				pair.forEach((heapMB, j) => {
					const n = k * 20 + j;
					acc.add(input(n, { heapMB }));
				});
				windows.push(acc.closeOnSuspend()!);
			});
			const minima = windows.map((w) => w.main.heapUsedMin / MB);
			const fit = fitTrend(trendInputs(windows, 3 * 600_000, "mainHeap"))!;
			return { minima, slope: fit.slopeMBPerH, all: pairs.flat() };
		};
		const a = fitOf([
			[100, 103],
			[101, 104],
			[102, 105],
		]);
		const b = fitOf([
			[100, 101],
			[102, 103],
			[104, 105],
		]);
		// One 30-min aggregate over either run has the same min, max and mean.
		const stats = (xs: number[]) => [
			Math.min(...xs),
			Math.max(...xs),
			xs.reduce((n, x) => n + x, 0) / xs.length,
		];
		expect(stats(a.all)).toEqual(stats(b.all));
		expect(a.minima).toEqual([100, 101, 102]);
		expect(b.minima).toEqual([100, 102, 104]);
		expect(a.slope).toBeCloseTo(6);
		expect(b.slope).toBeCloseTo(12);
		expect(a.slope).not.toBeCloseTo(b.slope);
	});
});

describe("trendInputs", () => {
	it("spans awake time only: 5 awake h + 30 h suspend + 1 awake h gives 36 windows", () => {
		const windows: AppMemoryWindow[] = [];
		for (let k = 0; k < 36; k++) {
			const acc = createWindowAccumulator("run", k);
			const wallOffset = k >= 30 ? 30 * 3_600_000 : 0;
			for (let i = 0; i < 20; i++) {
				const n = k * 20 + i;
				acc.add(input(n, { ts: T0 + n * 30_000 + wallOffset }));
			}
			windows.push(acc.closeOnSuspend()!);
		}
		const pts = trendInputs(windows, 36 * 600_000, "mainHeap");
		expect(pts).toHaveLength(36);
		expect(pts[0]!.xHours).toBeCloseTo(300_000 / 3_600_000);
		expect(pts[0]!.yMB).toBe(100);
	});

	it("drops older windows and null renderer values", () => {
		const acc = createWindowAccumulator("run", 0);
		acc.add(input(0, { rendererHeapMB: null }));
		const w = acc.closeOnSuspend()!;
		expect(trendInputs([w], 1000, "rendererHeap")).toEqual([]);
		expect(trendInputs([w], 1000, "notAttributed")).toHaveLength(1);
		expect(trendInputs([w], 7 * 3_600_000, "notAttributed")).toEqual([]);
	});
});
