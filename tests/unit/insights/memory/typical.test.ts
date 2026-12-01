import { describe, expect, it } from "vitest";
import type { AppMemoryWindow } from "../../../../services/insights/memory/memory-payloads.js";
import {
	eligibleBaselineRuns,
	typicalAt,
	type RunWindows,
} from "../../../../services/insights/memory/typical.js";

const GB = 1024 ** 3;
const HOUR = 3_600_000;

function win(
	awakeStart: number,
	mean: number,
	sampledMs = 600_000,
): AppMemoryWindow {
	return {
		v: 1,
		windowIndex: 0,
		awakeStart,
		awakeEnd: awakeStart + 600_000,
		tsStart: 1,
		tsEnd: 2,
		sampleTs: [],
		lastSampleTs: 2,
		samples: sampledMs / 30_000,
		sampledMs,
		partial: false,
		main: { heapUsedMin: 0, terminalsEstLast: 0 },
		renderer: null,
		notAttributedMin: 0,
		ruleTotalMean: mean,
	};
}

function run(
	id: string,
	over: Partial<RunWindows> & { mean?: number; coverage?: number } = {},
): RunWindows {
	const { mean = GB, coverage = 1, ...rest } = over;
	const awakeUptimeMs = rest.awakeUptimeMs ?? 3 * HOUR;
	const windows: AppMemoryWindow[] = [];
	const count = Math.floor(awakeUptimeMs / 600_000);
	for (let k = 0; k < count; k++) {
		windows.push(win(k * 600_000, mean, 600_000 * coverage));
	}
	return {
		appRunId: id,
		firstTs: 1000,
		end: "quit",
		awakeUptimeMs,
		windows,
		...rest,
	};
}

describe("eligibleBaselineRuns", () => {
	it("excludes the current run, open runs and runs with > 10 % gaps", () => {
		const runs = [
			run("cur"),
			run("open", { end: "open" }),
			run("gappy", { coverage: 0.85 }),
			run("ok", { coverage: 0.95 }),
			run("crashed", { end: "crashed" }),
		];
		expect(eligibleBaselineRuns(runs, "cur").map((r) => r.appRunId)).toEqual([
			"ok",
			"crashed",
		]);
	});

	it("returns newest first, at most 10", () => {
		const runs = Array.from({ length: 12 }, (_, i) =>
			run(`r${i}`, { firstTs: 1000 + i }),
		);
		const got = eligibleBaselineRuns(runs, "none");
		expect(got).toHaveLength(10);
		expect(got[0]!.appRunId).toBe("r11");
		expect(got[9]!.appRunId).toBe("r2");
	});
});

describe("typicalAt", () => {
	it("is null with fewer than 3 runs", () => {
		expect(typicalAt([run("a"), run("b")], 0)).toBeNull();
	});

	it("takes p25 and p75 across runs by linear interpolation", () => {
		const runs = [
			run("a", { mean: 1.0 * GB }),
			run("b", { mean: 1.2 * GB }),
			run("c", { mean: 1.4 * GB }),
		];
		const t = typicalAt(runs, 1)!;
		expect(t.runs).toBe(3);
		expect(t.p75).toBeCloseTo(1.3 * GB);
		expect(t.p25).toBeCloseTo(1.1 * GB);
	});

	it("skips runs shorter than the hour bucket end", () => {
		const runs = [
			run("a"),
			run("b"),
			run("c"),
			run("short", { awakeUptimeMs: 1.5 * HOUR }),
		];
		expect(typicalAt(runs, 1)!.runs).toBe(3);
		expect(typicalAt(runs, 0)!.runs).toBe(4);
	});

	it("only averages windows whose awakeStart lies in the hour", () => {
		const mk = (id: string, h0: number, h1: number): RunWindows => ({
			...run(id),
			windows: [win(0, h0), win(HOUR, h1)],
		});
		const t = typicalAt([mk("a", 1, 10), mk("b", 1, 20), mk("c", 1, 30)], 1)!;
		expect(t.p75).toBe(25);
	});
});
