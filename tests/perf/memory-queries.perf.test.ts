import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type {
	AppMemoryAgg,
	AppMemoryWindow,
	Stat,
} from "../../services/insights/memory/memory-payloads.js";
import {
	memoryRuns,
	memoryTypical,
} from "../../services/insights/memory/memory-queries.js";
import { insertObservation } from "../../services/insights/store/observations.js";
import { sampleFixture } from "../unit/insights/memory/fixtures.js";
import { migrate } from "../../services/insights/store/schema.js";

const DAY = 86_400_000;
const BUCKET = 1_800_000;
const WINDOW = 600_000;
const SAMPLE = 30_000;
/** One run per day across the 365-day retention. */
const RUNS = 365;
const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const MB = 2 ** 20;

function stat(ts: number, value: number): Stat {
	return {
		first: value,
		firstTs: ts,
		last: value,
		lastTs: ts,
		min: value,
		mean: value,
		max: value,
	};
}

function agg(bucketStart: number, total: number): AppMemoryAgg {
	const sampleTs = Array.from(
		{ length: BUCKET / SAMPLE },
		(_, i) => bucketStart + i * SAMPLE,
	);
	const series = { ...stat(bucketStart, total / 4), count: 60, measured: true };
	return {
		v: 1,
		bucketStart,
		bucketMs: BUCKET,
		samples: sampleTs.length,
		sampleTs,
		series: {
			main: series,
			renderer: series,
			insightsWindow: { ...series, count: 0 },
			gpu: series,
			helpers: series,
			mainHeap: series,
			rendererHeap: series,
		},
		totals: {
			total: stat(bucketStart, total),
			terminalsEst: stat(bucketStart, 10 * MB),
			notAttributed: stat(bucketStart, total - 10 * MB),
		},
		terminals: Array.from({ length: 8 }, (_, i) => ({
			sessionId: `term-${i}`,
			side: i % 2 === 0 ? ("renderer" as const) : ("main" as const),
			estFirst: MB,
			estFirstTs: bucketStart,
			estLast: MB,
			estLastTs: bucketStart,
			estMin: MB,
			estMean: MB,
			estMax: MB,
			rowsMax: 1_000,
			colsLast: 80,
			stateLast: "live" as const,
			processSessionId: `proc-${i}`,
			workspaceId: "ws-1",
			worktreeId: "wt-1",
			provider: "claude",
			samples: 60,
		})),
		rendererStaleSamples: 0,
	};
}

function trendWindow(
	index: number,
	tsStart: number,
	mean: number,
): AppMemoryWindow {
	return {
		v: 1,
		windowIndex: index,
		awakeStart: index * WINDOW,
		awakeEnd: (index + 1) * WINDOW,
		tsStart,
		tsEnd: tsStart + WINDOW - SAMPLE,
		sampleTs: Array.from(
			{ length: WINDOW / SAMPLE },
			(_, i) => tsStart + i * SAMPLE,
		),
		lastSampleTs: tsStart + WINDOW - SAMPLE,
		samples: WINDOW / SAMPLE,
		sampledMs: WINDOW,
		partial: false,
		main: { heapUsedMin: 50 * MB, terminalsEstLast: 5 * MB },
		renderer: { heapUsedMin: 80 * MB, terminalsEstLast: 5 * MB },
		notAttributedMin: 300 * MB,
		ruleTotalMean: mean,
	};
}

/** One run per day: 48 aggregates, 144 trend windows and a run-end marker. */
function seed(db: Database.Database): void {
	let seq = 0;
	const put = (
		kind: string,
		runId: string,
		ts: number,
		payload: Record<string, unknown>,
	) =>
		insertObservation(db, {
			eventId: `${kind}_${runId}_${ts}_${seq++}`,
			kind,
			source: "app",
			origin: "app-managed",
			tsPrecision: "exact",
			eventTs: ts,
			parserVersion: 1,
			schemaVersion: 1,
			ingestedAt: 0,
			subjectId: null,
			appRunId: runId,
			payload,
		});
	db.transaction(() => {
		for (let r = 0; r < RUNS; r++) {
			const runId = `run-${r}`;
			const start = T0 + r * DAY;
			for (let b = 0; b < DAY / BUCKET; b++) {
				const ts = start + b * BUCKET;
				put("app.memory.agg", runId, ts, {
					...agg(ts, (400 + b) * MB),
				});
			}
			for (let w = 0; w < DAY / WINDOW; w++) {
				const ts = start + w * WINDOW;
				put("app.memory.window", runId, ts, {
					...trendWindow(w, ts, (400 + w) * MB),
				});
			}
			put("app.memory.run-end", runId, start + DAY - SAMPLE + 1, { v: 1 });
		}
		// The open run: 24 h of raw samples not yet thinned.
		const open = T0 + RUNS * DAY;
		for (let ts = open; ts < open + DAY; ts += SAMPLE) {
			put("app.memory", "current", ts, { ...sampleFixture() });
		}
	})();
}

function medianMs(fn: () => void, runs = 7): number {
	const durations: number[] = [];
	for (let i = 0; i < runs; i++) {
		const t0 = performance.now();
		fn();
		durations.push(performance.now() - t0);
	}
	durations.sort((a, b) => a - b);
	return durations[Math.floor(durations.length / 2)]!;
}

describe("memory queries perf", () => {
	const db = new Database(":memory:");
	migrate(db);
	seed(db);
	const now = T0 + (RUNS + 1) * DAY;
	const hours = Array.from({ length: 48 }, (_, i) => i);

	it("a cold memoryRuns stays under the 2 s worker query timeout", () => {
		const t0 = performance.now();
		expect(memoryRuns(db, now)).toHaveLength(RUNS + 1);
		const ms = performance.now() - t0;
		process.stderr.write(`\nmemoryRuns cold ${ms.toFixed(1)} ms\n`);
		expect(ms).toBeLessThan(2_000);
	});

	it("memoryRuns over a year of runs < 500 ms median", () => {
		const ms = medianMs(() => memoryRuns(db, now));
		process.stderr.write(`\nmemoryRuns median ${ms.toFixed(1)} ms\n`);
		expect(ms).toBeLessThan(500);
	});

	it("memoryRuns after each new open-run sample < 500 ms median", () => {
		let ts = T0 + (RUNS + 1) * DAY;
		const ms = medianMs(() => {
			insertObservation(db, {
				eventId: `app.memory_current_${ts}`,
				kind: "app.memory",
				source: "app",
				origin: "app-managed",
				tsPrecision: "exact",
				eventTs: ts,
				parserVersion: 1,
				schemaVersion: 1,
				ingestedAt: 0,
				subjectId: null,
				appRunId: "current",
				payload: { ...sampleFixture() },
			});
			ts += SAMPLE;
			memoryRuns(db, now);
		});
		process.stderr.write(`\nmemoryRuns refresh median ${ms.toFixed(1)} ms\n`);
		expect(ms).toBeLessThan(500);
	});

	it("memoryTypical over a year of runs < 500 ms median", () => {
		expect(memoryTypical(db, "current", hours)[0]).not.toBeNull();
		const ms = medianMs(() => memoryTypical(db, "current", hours));
		process.stderr.write(`\nmemoryTypical median ${ms.toFixed(1)} ms\n`);
		expect(ms).toBeLessThan(500);
	});
});
