import { describe, expect, it } from "vitest";
import {
	createRunTracker,
	runEndsFor,
} from "../../../../services/insights/memory/run-tracker.js";
import { MEMORY_RULES } from "../../../../services/insights/memory/memory-rules.js";

const H = 3_600_000;

describe("MEMORY_RULES", () => {
	it("holds the starting thresholds", () => {
		expect(MEMORY_RULES).toEqual({
			gapMs: 90_000,
			orphanSamples: 3,
			countMismatchMs: 600_000,
			heapTrendSlopeMBPerH: 2,
			heapTrendR2: 0.8,
			terminalGrowthShare: 0.25,
			unattributedSlopeMBPerH: 50,
			aboveTypicalHoldMs: 1_800_000,
			ceilingHoldMs: 300_000,
			ceilingBytes: 3 * 1024 ** 3,
			windowAwakeMs: 600_000,
			trendHorizonAwakeMs: 21_600_000,
			minTrendWindows: 18,
			resolveAfterMs: 1_800_000,
			footprintEveryMs: 300_000,
			footprintTimeoutMs: 2_000,
			footprintEnabled: true,
			aggBucketMs: 1_800_000,
			rawRetentionMs: 86_400_000,
			typicalRuns: 10,
			typicalMinRuns: 3,
			typicalFactor: 1.15,
			typicalPercentile: 0.75,
			typicalBucketAwakeMs: 3_600_000,
			typicalMaxGapShare: 0.1,
		});
	});
});

describe("createRunTracker", () => {
	it("excludes a 1 h suspend from awake uptime", () => {
		const t = createRunTracker("run-1");
		t.push({ kind: "sample", ts: 1_000 });
		t.push({ kind: "suspend", ts: 31_000 });
		t.push({ kind: "resume", ts: 31_000 + H });
		const r = t.push({ kind: "sample", ts: 31_000 + H + 10_000 });
		expect(r.awakeMs).toBe(40_000);
		expect(t.awakeAt(31_000 + H + 10_000)).toBe(40_000);
		expect(t.suspendedIntervals()).toEqual([[31_000, 31_000 + H]]);
		expect(t.firstTs()).toBe(1_000);
		expect(t.lastSampleTs()).toBe(31_000 + H + 10_000);
	});

	it("flags a gap above 90 s, not at 90 s", () => {
		const t = createRunTracker("run-1");
		expect(t.push({ kind: "sample", ts: 0 }).gap).toBe(false);
		expect(t.push({ kind: "sample", ts: 90_000 }).gap).toBe(false);
		expect(t.push({ kind: "sample", ts: 181_000 }).gap).toBe(true);
	});

	it("flags the first sample after a suspend as a gap", () => {
		const t = createRunTracker("run-1");
		t.push({ kind: "sample", ts: 0 });
		t.push({ kind: "suspend", ts: 10_000 });
		t.push({ kind: "resume", ts: 20_000 });
		expect(t.push({ kind: "sample", ts: 30_000 }).gap).toBe(true);
		expect(t.push({ kind: "sample", ts: 60_000 }).gap).toBe(false);
	});

	it("ends an unclosed suspend at the next sample", () => {
		const t = createRunTracker("run-1");
		t.push({ kind: "sample", ts: 0 });
		t.push({ kind: "suspend", ts: 10_000 });
		const r = t.push({ kind: "sample", ts: 70_000 });
		expect(t.suspendedIntervals()).toEqual([[10_000, 70_000]]);
		expect(r.awakeMs).toBe(10_000);
		expect(r.gap).toBe(true);
	});

	it("ignores a sample not newer than the last one", () => {
		const t = createRunTracker("run-1");
		t.push({ kind: "sample", ts: 100_000 });
		const r = t.push({ kind: "sample", ts: 50_000 });
		expect(r.gap).toBe(false);
		expect(t.lastSampleTs()).toBe(100_000);
		expect(t.push({ kind: "sample", ts: 130_000 }).gap).toBe(false);
	});

	it("tracks run-end", () => {
		const t = createRunTracker("run-1");
		expect(t.ended()).toBe(false);
		expect(t.firstTs()).toBeNull();
		expect(t.lastSampleTs()).toBeNull();
		t.push({ kind: "sample", ts: 5 });
		t.push({ kind: "run-end", ts: 10 });
		expect(t.ended()).toBe(true);
	});
});

describe("runEndsFor", () => {
	it("classifies open, crashed and quit", () => {
		const ends = runEndsFor([
			{ appRunId: "a", firstTs: 100, hasRunEnd: false },
			{ appRunId: "b", firstTs: 200, hasRunEnd: true },
			{ appRunId: "c", firstTs: 300, hasRunEnd: false },
		]);
		expect(ends.get("a")).toBe("crashed");
		expect(ends.get("b")).toBe("quit");
		expect(ends.get("c")).toBe("open");
	});
});
