import { describe, expect, it } from "vitest";
import {
	estimateBytes,
	resolveSampleTotals,
	type FootprintCarry,
} from "../../../../services/insights/memory/totals.js";
import {
	mirrorRecord,
	rendererPartFixture,
	sampleFixture,
} from "./fixtures.js";

const gpu = (pid: number, ws: number) => ({
	pid,
	type: "GPU",
	serviceName: null,
	creationTime: 1,
	workingSetBytes: ws,
});

describe("estimateBytes", () => {
	it("is rows * cols * 12", () => {
		expect(estimateBytes(10_000, 80)).toBe(9_600_000);
	});
});

describe("resolveSampleTotals", () => {
	it("sums terminal estimates over both sides and derives notAttributed", () => {
		const t = resolveSampleTotals(sampleFixture(), new Map());
		expect(t.terminalsEstBySide).toEqual({ renderer: 96_000, main: 96_000 });
		expect(t.terminalsEst).toBe(192_000);
		expect(t.main).toBe(150_000_000);
		expect(t.renderer).toBe(300_000_000);
		expect(t.notAttributed).toBe(450_000_000 - 192_000);
		expect(t.mainHeap).toBe(60_000_000);
		expect(t.rendererHeap).toBe(100_000_000);
		expect(t.gpu).toBeNull();
		expect(t.helpers).toEqual({ bytes: 0, measured: true });
		expect(t.insightsWindow).toBeNull();
	});

	it("puts unmeasured GPU in total but not ruleTotal", () => {
		const s = sampleFixture();
		s.processes.push(gpu(300, 80_000_000));
		const t = resolveSampleTotals(s, new Map());
		expect(t.gpu).toEqual({ bytes: 80_000_000, measured: false });
		expect(t.total).toBe(450_000_000 + 80_000_000);
		expect(t.ruleTotal).toBe(450_000_000);
	});

	it("uses carried footprint for measured GPU in both totals", () => {
		const s = sampleFixture();
		s.processes.push(gpu(300, 80_000_000));
		const carry: FootprintCarry = new Map([
			[300, { bytes: 120_000_000, measuredAt: 5 }],
		]);
		const t = resolveSampleTotals(s, carry);
		expect(t.gpu).toEqual({ bytes: 120_000_000, measured: true });
		expect(t.total).toBe(570_000_000);
		expect(t.ruleTotal).toBe(570_000_000);
	});

	it("ignores carry for pids absent from the sample", () => {
		const s = sampleFixture();
		s.processes.push(gpu(301, 80_000_000));
		const carry: FootprintCarry = new Map([
			[300, { bytes: 999_000_000, measuredAt: 5 }],
		]);
		const t = resolveSampleTotals(s, carry);
		expect(t.gpu).toEqual({ bytes: 80_000_000, measured: false });
		expect(t.total).toBe(530_000_000);
		expect(t.ruleTotal).toBe(450_000_000);
	});

	it("treats non-GPU, non-main, non-renderer processes as helpers", () => {
		const s = sampleFixture();
		s.processes.push({ ...gpu(400, 10_000_000), type: "Utility" });
		const t = resolveSampleTotals(s, new Map());
		expect(t.helpers).toEqual({ bytes: 10_000_000, measured: false });
		expect(t.gpu).toBeNull();
		expect(t.ruleTotal).toBe(450_000_000);
	});

	it("applies carry per pid: ruleTotal adds only measured helper bytes", () => {
		const s = sampleFixture();
		s.processes.push(
			{ ...gpu(400, 10_000_000), type: "Utility" },
			{ ...gpu(401, 20_000_000), type: "Utility" },
		);
		const carry: FootprintCarry = new Map([
			[400, { bytes: 15_000_000, measuredAt: 5 }],
		]);
		const t = resolveSampleTotals(s, carry);
		expect(t.helpers).toEqual({ bytes: 35_000_000, measured: false });
		expect(t.total).toBe(450_000_000 + 35_000_000);
		expect(t.ruleTotal).toBe(450_000_000 + 15_000_000);
	});

	it("treats Tab processes as renderers even when unreported", () => {
		const s = sampleFixture();
		s.processes.push({ ...gpu(500, 40_000_000), type: "Tab" });
		const t = resolveSampleTotals(s, new Map());
		expect(t.helpers.bytes).toBe(0);
		expect(t.gpu).toBeNull();
	});

	it("nulls a stale renderer and excludes its entries", () => {
		const t = resolveSampleTotals(
			sampleFixture({ rendererStale: true }),
			new Map(),
		);
		expect(t.renderer).toBeNull();
		expect(t.rendererHeap).toBeNull();
		expect(t.terminalsEstBySide.renderer).toBe(0);
		expect(t.notAttributed).toBe(150_000_000 - 96_000);
		expect(t.total).toBe(150_000_000);
	});

	it("counts a fresh insights window privately in total and ruleTotal", () => {
		const s = sampleFixture({
			insightsWindow: rendererPartFixture({
				pid: 250,
				privateBytes: 70_000_000,
				entries: null,
			}),
			mainMirrors: [mirrorRecord({ rowsHeld: 0 })],
		});
		const t = resolveSampleTotals(s, new Map());
		expect(t.insightsWindow).toBe(70_000_000);
		expect(t.total).toBe(520_000_000);
		expect(t.ruleTotal).toBe(520_000_000);
		expect(
			resolveSampleTotals({ ...s, insightsWindowStale: true }, new Map())
				.insightsWindow,
		).toBeNull();
	});
});
