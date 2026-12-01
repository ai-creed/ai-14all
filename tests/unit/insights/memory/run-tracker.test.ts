import { describe, expect, it } from "vitest";
import {
	createRunTracker,
	runEndsFor,
} from "../../../../services/insights/memory/run-tracker.js";
import { MEMORY_RULES } from "../../../../services/insights/memory/memory-rules.js";

const H = 3_600_000;

describe("MEMORY_RULES", () => {
	it("holds the starting thresholds", () => {
		expect(MEMORY_RULES.gapMs).toBe(90_000);
		expect(MEMORY_RULES.orphanSamples).toBe(3);
		expect(MEMORY_RULES.ceilingBytes).toBe(3 * 1024 ** 3);
		expect(MEMORY_RULES.footprintEnabled).toBe(true);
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
