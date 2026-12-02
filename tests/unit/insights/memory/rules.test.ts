import { describe, expect, it } from "vitest";
import type { AppMemoryWindow } from "../../../../services/insights/memory/memory-payloads.js";
import { MEMORY_RULES } from "../../../../services/insights/memory/memory-rules.js";
import {
	absoluteCeilingHit,
	aboveTypicalHit,
	countMismatchHits,
	heapTrendHit,
	orphanHits,
	unattributedGrowthHit,
} from "../../../../services/insights/memory/rules.js";
import type { SampleTotals } from "../../../../services/insights/memory/totals.js";
import {
	mirrorRecord,
	rendererPartFixture,
	sampleFixture,
} from "./fixtures.js";

const MB = 1024 * 1024;
const WINDOW_MS = 600_000;
const HOUR_MS = 3_600_000;
const NONE: ReadonlySet<string> = new Set();

function rendererEntry(sessionId: string, removed = false) {
	return { ...rendererPartFixture().entries![0]!, sessionId, removed };
}

interface SeriesOptions {
	count: number;
	slopeMBPerH: number;
	noiseMB?: number;
	terminalGrowthMB?: number;
	notAttributed?: boolean;
	rendererNull?: boolean;
}

function windows(opts: SeriesOptions): AppMemoryWindow[] {
	const { count, slopeMBPerH, noiseMB = 0, terminalGrowthMB = 0 } = opts;
	return Array.from({ length: count }, (_, i) => {
		const awakeStart = i * WINDOW_MS;
		const xHours = (awakeStart + WINDOW_MS / 2) / HOUR_MS;
		const noise = (i % 2 === 0 ? 1 : -1) * noiseMB;
		const bytes = Math.round((200 + slopeMBPerH * xHours + noise) * MB);
		const terminalsEstLast = Math.round(
			((terminalGrowthMB * i) / Math.max(count - 1, 1)) * MB,
		);
		return {
			v: 1,
			windowIndex: i,
			awakeStart,
			awakeEnd: awakeStart + WINDOW_MS,
			tsStart: 1_000_000 + awakeStart,
			tsEnd: 1_000_000 + awakeStart + WINDOW_MS - 30_000,
			sampleTs: [],
			lastSampleTs: 1_000_000 + awakeStart,
			samples: 20,
			sampledMs: WINDOW_MS,
			partial: false,
			main: {
				heapUsedMin: opts.notAttributed ? 1 : bytes,
				terminalsEstLast,
			},
			renderer: opts.rendererNull
				? null
				: {
						heapUsedMin: opts.notAttributed ? 1 : bytes,
						terminalsEstLast,
					},
			notAttributedMin: opts.notAttributed ? bytes : 1,
			ruleTotalMean: 0,
		} satisfies AppMemoryWindow;
	});
}

function totals(ruleTotal: number): SampleTotals {
	return {
		main: 0,
		renderer: null,
		insightsWindow: null,
		gpu: null,
		helpers: { bytes: 0, measured: true },
		terminalsEst: 0,
		terminalsEstBySide: { renderer: 0, main: 0 },
		total: ruleTotal,
		ruleTotal,
		notAttributed: 0,
		mainHeap: 0,
		rendererHeap: null,
	};
}

describe("orphanHits", () => {
	it("flags a removed renderer entry as critical", () => {
		const sample = sampleFixture({
			mainWindow: rendererPartFixture({ entries: [rendererEntry("t1", true)] }),
		});
		expect(orphanHits(sample)).toEqual([
			{
				key: { rule: "orphan-terminal", process: "renderer", subject: "t1" },
				severity: "critical",
				evidence: { sessionId: "t1", side: "renderer" },
			},
		]);
	});

	it("ignores an entry that is not removed", () => {
		expect(orphanHits(sampleFixture())).toEqual([]);
	});

	it("skips the renderer side when it is stale", () => {
		const sample = sampleFixture({
			rendererStale: true,
			mainWindow: rendererPartFixture({ entries: [rendererEntry("t1", true)] }),
		});
		expect(orphanHits(sample)).toEqual([]);
	});

	it("flags a main mirror that is neither live nor adopted", () => {
		const sample = sampleFixture({
			mainMirrors: [
				mirrorRecord({ sessionId: "m1", live: false, adopted: false }),
				mirrorRecord({ sessionId: "m2", live: false, adopted: true }),
				mirrorRecord({ sessionId: "m3", live: true, adopted: false }),
			],
		});
		const hits = orphanHits(sample);
		expect(hits.map((h) => h.key)).toEqual([
			{ rule: "orphan-terminal", process: "main", subject: "m1" },
		]);
		expect(hits[0]!.severity).toBe("critical");
	});

	it("emits one hit per session per side", () => {
		const sample = sampleFixture({
			mainMirrors: [
				mirrorRecord({ sessionId: "m1", live: false }),
				mirrorRecord({ sessionId: "m1", live: false }),
			],
			mainWindow: rendererPartFixture({
				entries: [rendererEntry("m1", true), rendererEntry("m1", true)],
			}),
		});
		expect(orphanHits(sample)).toHaveLength(2);
	});
});

describe("countMismatchHits", () => {
	it("reports a missing expected id on the renderer side", () => {
		const sample = sampleFixture({
			mainWindow: rendererPartFixture({
				expected: [
					{ terminalSessionId: "term-1", processSessionId: "p1" },
					{ terminalSessionId: "t2", processSessionId: "p2" },
				],
			}),
		});
		expect(countMismatchHits(sample, NONE)).toEqual([
			{
				key: {
					rule: "count-mismatch",
					process: "renderer",
					subject: "renderer",
				},
				severity: "warning",
				evidence: { side: "renderer", missing: ["t2"], extra: [] },
			},
		]);
	});

	it("reports an extra main mirror", () => {
		const sample = sampleFixture({
			mainMirrors: [mirrorRecord(), mirrorRecord({ sessionId: "stray" })],
		});
		const hits = countMismatchHits(sample, NONE);
		expect(hits).toHaveLength(1);
		expect(hits[0]!.key).toEqual({
			rule: "count-mismatch",
			process: "main",
			subject: "main",
		});
		expect(hits[0]!.evidence).toMatchObject({ missing: [], extra: ["stray"] });
	});

	it("gives no hit when everything matches, including a restarting session", () => {
		const sample = sampleFixture({
			mainWindow: rendererPartFixture({
				expected: [{ terminalSessionId: "term-1", processSessionId: "proc-1" }],
			}),
		});
		expect(countMismatchHits(sample, NONE)).toEqual([]);
	});

	it("gives no hit for a live adopted mirror that appears once", () => {
		const sample = sampleFixture({
			mainMirrors: [mirrorRecord({ live: true, adopted: true })],
		});
		expect(countMismatchHits(sample, NONE)).toEqual([]);
	});

	it("gives no hit when every extra is explained by an open orphan", () => {
		const sample = sampleFixture({
			mainMirrors: [mirrorRecord(), mirrorRecord({ sessionId: "stray" })],
		});
		expect(countMismatchHits(sample, new Set(["stray"]))).toEqual([]);
	});

	it("still reports when an orphan explains only some extras", () => {
		const sample = sampleFixture({
			mainMirrors: [
				mirrorRecord(),
				mirrorRecord({ sessionId: "a" }),
				mirrorRecord({ sessionId: "b" }),
			],
		});
		expect(countMismatchHits(sample, new Set(["a"]))).toHaveLength(1);
	});

	it("still reports a missing id even when extras are orphan-explained", () => {
		const sample = sampleFixture({
			mainMirrors: [mirrorRecord({ sessionId: "stray" })],
		});
		const hits = countMismatchHits(sample, new Set(["stray"]));
		expect(hits[0]!.evidence).toMatchObject({ missing: ["term-1"] });
	});

	it("reports duplicate mirror ids", () => {
		const sample = sampleFixture({ duplicateMirrorIds: ["term-1"] });
		const hits = countMismatchHits(sample, NONE);
		expect(hits).toHaveLength(1);
		expect(hits[0]!.evidence).toMatchObject({ duplicates: ["term-1"] });
	});

	it("skips the renderer side when stale or without a registry snapshot", () => {
		const gone = {
			expected: [{ terminalSessionId: "x", processSessionId: "y" }],
		};
		expect(
			countMismatchHits(
				sampleFixture({
					rendererStale: true,
					mainWindow: rendererPartFixture(gone),
				}),
				NONE,
			),
		).toEqual([]);
		expect(
			countMismatchHits(
				sampleFixture({
					mainWindow: rendererPartFixture({ ...gone, entries: null }),
				}),
				NONE,
			),
		).toEqual([]);
		expect(
			countMismatchHits(sampleFixture({ mainWindow: null }), NONE),
		).toEqual([]);
	});
});

describe("heapTrendHit", () => {
	const now = 36 * WINDOW_MS;

	it("fires on 36 windows growing 4.1 MB/h with r2 around 0.93", () => {
		const hit = heapTrendHit(
			windows({ count: 36, slopeMBPerH: 4.1, noiseMB: 0.6 }),
			now,
			"renderer",
		);
		expect(hit).not.toBeNull();
		expect(hit!.key).toEqual({
			rule: "heap-trend",
			process: "renderer",
			subject: null,
		});
		expect(hit!.severity).toBe("warning");
		const evidence = hit!.evidence as Record<string, number | number[]>;
		expect(Object.keys(evidence).sort()).toEqual(
			[
				"heapMinFirstMB",
				"heapMinLastMB",
				"r2",
				"sampleRange",
				"slopeMBPerH",
				"terminalEstGrowthMB",
				"windowH",
			].sort(),
		);
		expect(evidence.slopeMBPerH as number).toBeCloseTo(4.1, 0);
		expect(evidence.r2 as number).toBeGreaterThanOrEqual(0.8);
		expect(evidence.windowH).toBe(6);
		expect(evidence.sampleRange).toEqual([1_000_000, 1_000_000 + now - 30_000]);
	});

	it("fires for the main side as well", () => {
		const hit = heapTrendHit(
			windows({ count: 36, slopeMBPerH: 4 }),
			now,
			"main",
		);
		expect(hit!.key.process).toBe("main");
	});

	it("does not fire at 1.9 MB/h", () => {
		expect(
			heapTrendHit(windows({ count: 36, slopeMBPerH: 1.9 }), now, "main"),
		).toBeNull();
	});

	it("does not fire when r2 is below the threshold", () => {
		expect(
			heapTrendHit(
				windows({ count: 36, slopeMBPerH: 4.1, noiseMB: 40 }),
				now,
				"main",
			),
		).toBeNull();
	});

	it("does not fire when terminals explain 40 percent of the growth", () => {
		// 4 MB/h over 35 windows of 1/6 h is about 23.3 MB of heap growth.
		const heapGrowth = 4 * (35 / 6);
		expect(
			heapTrendHit(
				windows({
					count: 36,
					slopeMBPerH: 4,
					terminalGrowthMB: heapGrowth * 0.4,
				}),
				now,
				"main",
			),
		).toBeNull();
	});

	it("fires when terminals explain only 10 percent of the growth", () => {
		const heapGrowth = 4 * (35 / 6);
		expect(
			heapTrendHit(
				windows({
					count: 36,
					slopeMBPerH: 4,
					terminalGrowthMB: heapGrowth * 0.1,
				}),
				now,
				"main",
			),
		).not.toBeNull();
	});

	it("does not fire with 17 windows", () => {
		expect(
			heapTrendHit(
				windows({ count: 17, slopeMBPerH: 4.1 }),
				17 * WINDOW_MS,
				"main",
			),
		).toBeNull();
	});

	it("fires with exactly the minimum window count", () => {
		expect(
			heapTrendHit(
				windows({ count: MEMORY_RULES.minTrendWindows, slopeMBPerH: 6 }),
				MEMORY_RULES.minTrendWindows * WINDOW_MS,
				"main",
			),
		).not.toBeNull();
	});

	it("ignores windows without a renderer part for the renderer side", () => {
		expect(
			heapTrendHit(
				windows({ count: 36, slopeMBPerH: 4.1, rendererNull: true }),
				now,
				"renderer",
			),
		).toBeNull();
	});
});

describe("unattributedGrowthHit", () => {
	const now = 36 * WINDOW_MS;

	it("fires at 55 MB/h", () => {
		const hit = unattributedGrowthHit(
			windows({ count: 36, slopeMBPerH: 55, notAttributed: true }),
			now,
		);
		expect(hit).not.toBeNull();
		expect(hit!.key).toEqual({
			rule: "unattributed-growth",
			process: null,
			subject: null,
		});
		expect(hit!.severity).toBe("warning");
		expect(hit!.evidence).toMatchObject({ windowH: 6 });
	});

	it("does not fire at 45 MB/h", () => {
		expect(
			unattributedGrowthHit(
				windows({ count: 36, slopeMBPerH: 45, notAttributed: true }),
				now,
			),
		).toBeNull();
	});

	it("does not fire when r2 is low", () => {
		expect(
			unattributedGrowthHit(
				windows({
					count: 36,
					slopeMBPerH: 55,
					noiseMB: 400,
					notAttributed: true,
				}),
				now,
			),
		).toBeNull();
	});

	it("does not fire with too few windows", () => {
		expect(
			unattributedGrowthHit(
				windows({ count: 10, slopeMBPerH: 55, notAttributed: true }),
				10 * WINDOW_MS,
			),
		).toBeNull();
	});
});

describe("aboveTypicalHit", () => {
	const typical = { p25: 800, p75: 1000, runs: 5 };

	it("fires at 1.16 x p75 as a notice", () => {
		const hit = aboveTypicalHit(totals(1160), typical);
		expect(hit).toEqual({
			key: { rule: "above-typical", process: null, subject: null },
			severity: "notice",
			evidence: { ruleTotal: 1160, p75: 1000, p25: 800, runs: 5, factor: 1.16 },
		});
	});

	it("does not fire at 1.14 x p75", () => {
		expect(aboveTypicalHit(totals(1140), typical)).toBeNull();
	});

	it("does not fire without a baseline", () => {
		expect(aboveTypicalHit(totals(10 ** 12), null)).toBeNull();
	});
});

describe("absoluteCeilingHit", () => {
	const GIB3 = 3 * 1024 ** 3;

	it("fires at 3 GiB", () => {
		const hit = absoluteCeilingHit(totals(GIB3));
		expect(hit).toEqual({
			key: { rule: "absolute-ceiling", process: null, subject: null },
			severity: "warning",
			evidence: { ruleTotal: GIB3, ceilingBytes: GIB3 },
		});
	});

	it("does not fire one byte below", () => {
		expect(absoluteCeilingHit(totals(GIB3 - 1))).toBeNull();
	});
});
