import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markerObservation } from "../../../../services/insights/memory/assemble-sample.js";
import { listFindings } from "../../../../services/insights/memory/findings-store.js";
import { createMemoryMonitor } from "../../../../services/insights/memory/memory-monitor.js";
import type {
	AppMemory,
	AppMemoryWindow,
} from "../../../../services/insights/memory/memory-payloads.js";
import {
	fitTrend,
	trendInputs,
} from "../../../../services/insights/memory/trend-windows.js";
import {
	insertObservation,
	type ObservationInput,
} from "../../../../services/insights/store/observations.js";
import { migrate } from "../../../../services/insights/store/schema.js";
import { sampleFixture } from "./fixtures.js";

const T0 = 1_700_000_000_000;
const S = 30_000;
const MB = 1024 * 1024;
const HOUR = 3_600_000;
const RUN = "R";
const AWAKE_BEFORE = 600; // 5 sampled awake hours
const AWAKE_AFTER = 120; // 1 sampled awake hour
const SUSPEND_TS = T0 + AWAKE_BEFORE * S;
const RESUME_TS = SUSPEND_TS + 30 * HOUR;

type Line = Record<string, unknown> & { event: string; ts: number };

interface Worker {
	db: Database.Database;
	logsDir: string;
	clock: { now: number };
	monitor: ReturnType<typeof createMemoryMonitor>;
}

const dirs: string[] = [];

beforeEach(() => {
	dirs.length = 0;
});

afterEach(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function startWorker(prev?: Worker): Worker {
	const db =
		prev?.db ??
		(() => {
			const d = new Database(":memory:");
			migrate(d);
			return d;
		})();
	const logsDir = prev?.logsDir ?? mkdtempSync(join(tmpdir(), "mem-recov-"));
	if (!prev) dirs.push(logsDir);
	const clock = prev?.clock ?? { now: T0 };
	const monitor = createMemoryMonitor({
		db,
		logsDir,
		now: () => clock.now,
		runFootprint: async () => ({ ok: true, results: [] }),
		post: () => {},
	});
	monitor.boot();
	return { db, logsDir, clock, monitor };
}

/** Mirrors the worker core: ingest inside the transaction, apply after commit. */
function deliver(w: Worker, obs: ObservationInput): void {
	w.clock.now = Math.max(w.clock.now, obs.eventTs ?? 0);
	const wrote = w.db.transaction(() =>
		w.monitor.ingest(obs) ? insertObservation(w.db, obs) : false,
	)();
	w.monitor.apply(obs, wrote);
}

/**
 * Heap minima about +4 MB/h, not-attributed about +60 MB/h over awake time,
 * terminals flat. A monotone wobble keeps the series non-linear, so a fit
 * over fewer windows gives a different slope.
 */
function sampleAt(awakeMs: number): AppMemory {
	const base = sampleFixture();
	const h = awakeMs / HOUR;
	const wobble = Math.sin((2 * Math.PI * h) / 1.5);
	return sampleFixture({
		main: {
			...base.main,
			heapUsed: Math.round(base.main.heapUsed + MB * (4 * h + 0.3 * wobble)),
			privateBytes: Math.round(
				base.main.privateBytes + MB * (60 * h + 5 * wobble),
			),
		},
	});
}

function sampleObs(ts: number, awakeMs: number): ObservationInput {
	return {
		eventId: `mem_${RUN}_${ts}`,
		kind: "app.memory",
		source: "app",
		origin: "app-managed",
		tsPrecision: "exact",
		eventTs: ts,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 0,
		subjectId: null,
		appRunId: RUN,
		payload: sampleAt(awakeMs),
	};
}

/** Producer events in order: 5 awake hours, a 30 h suspend, 1 awake hour. */
function sequence(): ObservationInput[] {
	const events: ObservationInput[] = [];
	for (let i = 0; i < AWAKE_BEFORE; i += 1) {
		events.push(sampleObs(T0 + i * S, i * S));
	}
	events.push(markerObservation("app.memory.suspend", SUSPEND_TS, RUN));
	events.push(markerObservation("app.memory.resume", RESUME_TS, RUN));
	for (let j = 0; j < AWAKE_AFTER; j += 1) {
		events.push(sampleObs(RESUME_TS + j * S, (AWAKE_BEFORE + j) * S));
	}
	return events;
}

function windows(db: Database.Database): AppMemoryWindow[] {
	return (
		db
			.prepare(
				"SELECT payload FROM observations WHERE kind = 'app.memory.window' AND app_run_id = ?",
			)
			.all(RUN) as { payload: string }[]
	)
		.map((r) => JSON.parse(r.payload) as AppMemoryWindow)
		.sort((a, b) => a.windowIndex - b.windowIndex);
}

function lines(w: Worker): Line[] {
	return readFileSync(join(w.logsDir, "memory-warnings.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as Line);
}

function evidence(
	w: Worker,
	rule: "heap-trend" | "unattributed-growth",
): Record<string, unknown> {
	const f = listFindings(w.db, RUN).find(
		(x) =>
			x.rule === rule &&
			(rule === "unattributed-growth" || x.process === "main"),
	);
	expect(f).toBeDefined();
	return f!.evidence;
}

const flush = () => new Promise((r) => setImmediate(r));

describe("createMemoryMonitor — long suspension, thinning, worker restart", () => {
	it("rebuilds the same trend fits and findings as an uninterrupted worker", async () => {
		const a = startWorker();
		const b0 = startWorker();
		for (const obs of sequence()) {
			deliver(a, obs);
			deliver(b0, obs);
		}
		await flush();

		const lastTs = RESUME_TS + (AWAKE_AFTER - 1) * S;
		for (const w of [a, b0]) {
			w.clock.now = lastTs;
			w.monitor.hourly();
		}
		const b = startWorker(b0);

		const extraAwake = (AWAKE_BEFORE + AWAKE_AFTER) * S;
		const extra = sampleObs(RESUME_TS + AWAKE_AFTER * S, extraAwake);
		deliver(a, extra);
		deliver(b, extra);
		await flush();

		const preSleepRaw = b.db
			.prepare(
				"SELECT COUNT(*) AS n FROM observations WHERE kind = 'app.memory' AND app_run_id = ? AND event_ts < ?",
			)
			.get(RUN, SUSPEND_TS) as { n: number };
		expect(preSleepRaw.n).toBe(0);
		const aggs = b.db
			.prepare(
				"SELECT COUNT(*) AS n FROM observations WHERE kind = 'app.memory.agg' AND app_run_id = ?",
			)
			.get(RUN) as { n: number };
		expect(aggs.n).toBeGreaterThan(0);
		expect(windows(b.db)).toHaveLength(36);
		expect(windows(b.db)).toEqual(windows(a.db));

		const series = {
			"heap-trend": { name: "mainHeap", slope: 4 },
			"unattributed-growth": { name: "notAttributed", slope: 60 },
		} as const;
		const firstWindow = windows(b.db)[0]!;
		expect(firstWindow.tsStart).toBe(T0);
		for (const rule of ["heap-trend", "unattributed-growth"] as const) {
			const ea = evidence(a, rule);
			const eb = evidence(b, rule);
			expect(eb).toEqual(ea);
			expect(eb.slopeMBPerH as number).toBeCloseTo(ea.slopeMBPerH as number, 9);
			expect(eb.r2 as number).toBeCloseTo(ea.r2 as number, 9);
			expect((eb.sampleRange as number[])[0]).toBe(T0);
			const expected = series[rule].slope;
			expect(Math.abs((eb.slopeMBPerH as number) - expected)).toBeLessThan(
				expected * 0.05,
			);
			const fit = fitTrend(
				trendInputs(windows(b.db), extraAwake, series[rule].name),
			);
			expect(fit?.n).toBe(36);
			expect(eb.slopeMBPerH as number).toBeCloseTo(fit!.slopeMBPerH, 9);
			expect(eb.r2 as number).toBeCloseTo(fit!.r2, 9);
		}

		const state = (w: Worker) =>
			listFindings(w.db, RUN)
				.map((f) => ({
					id: f.findingId,
					rule: f.rule,
					process: f.process,
					state: f.state,
				}))
				.sort((x, y) => x.id.localeCompare(y.id));
		expect(state(b)).toEqual(state(a));
		const open = state(b).filter((f) => f.state === "open");
		expect(open).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ rule: "heap-trend", process: "main" }),
				expect.objectContaining({ rule: "unattributed-growth" }),
			]),
		);

		const opens = (w: Worker) => lines(w).filter((l) => l.event === "open");
		expect(opens(b)).toEqual(opens(a));
		const ids = opens(b).map((l) => l.findingId);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.sort()).toEqual(open.map((f) => f.id).sort());
	});
});

/** Sample `i` of a main-heap ramp: +4 MB/h from a 300 MB offset, less `lowMB`. */
function rampObs(i: number, lowMB = 0): ObservationInput {
	const base = sampleFixture();
	const h = (i * S) / HOUR;
	return {
		eventId: `mem_${RUN}_${T0 + i * S}`,
		kind: "app.memory",
		source: "app",
		origin: "app-managed",
		tsPrecision: "exact",
		eventTs: T0 + i * S,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 0,
		subjectId: null,
		appRunId: RUN,
		payload: sampleFixture({
			main: {
				...base.main,
				heapUsed: Math.round(base.main.heapUsed + MB * (300 + 4 * h - lowMB)),
			},
		}),
	};
}

const heapLines = (w: Worker) =>
	lines(w).filter((l) => l.rule === "heap-trend" && l.process === "main");

describe("createMemoryMonitor — restart during a trend's true→false interval", () => {
	const LOW_FROM = 700; // 5h50: the window [5h50, 6h) is low
	const BREAK = 720; // 6h: that window closes and first breaks the fit
	const LAST = 840; // 7h
	const low = (i: number) => (i >= LOW_FROM ? 200 : 0);

	it("keeps the 30-min false duration across a reboot at the break", async () => {
		const a = startWorker();
		const b0 = startWorker();
		for (let i = 0; i <= BREAK; i += 1) {
			deliver(a, rampObs(i, low(i)));
			deliver(b0, rampObs(i, low(i)));
		}
		await flush();
		expect(heapLines(a).map((l) => l.event)).toEqual(["open"]);

		const b = startWorker(b0);
		deliver(a, rampObs(BREAK + 1, low(BREAK + 1)));
		deliver(b, rampObs(BREAK + 1, low(BREAK + 1)));
		await flush();
		expect(heapLines(b).map((l) => l.event)).toEqual(["open"]);
		expect(heapLines(a).map((l) => l.event)).toEqual(["open"]);

		for (let i = BREAK + 2; i <= LAST; i += 1) {
			deliver(a, rampObs(i, low(i)));
			deliver(b, rampObs(i, low(i)));
		}
		await flush();
		const resolved = heapLines(a).filter((l) => l.event === "resolved");
		expect(resolved).toHaveLength(1);
		expect(resolved[0]!.ts).toBeGreaterThanOrEqual(
			T0 + BREAK * S + 30 * 60_000,
		);
		expect(heapLines(b)).toEqual(heapLines(a));
		expect(lines(b)).toEqual(lines(a));
	});
});

describe("createMemoryMonitor — late sample older than the replay span", () => {
	const LATE = 125; // ~1h02, in a closed window ~3h before the newest sample
	const NEWEST = 480; // 4h
	const LAST = 600; // 5h

	it("rebuilds rule state when it changes a trend window, as a reboot would", async () => {
		const a = startWorker();
		const b0 = startWorker();
		for (let i = 0; i <= NEWEST; i += 1) {
			if (i === LATE) continue;
			deliver(a, rampObs(i));
			deliver(b0, rampObs(i));
		}
		await flush();
		expect(heapLines(a).map((l) => l.event)).toEqual(["open"]);

		// 300 MB below the ramp: that window's minimum breaks the fit.
		deliver(a, rampObs(LATE, 300));
		deliver(b0, rampObs(LATE, 300));
		await flush();
		const b = startWorker(b0);

		for (let i = NEWEST + 1; i <= LAST; i += 1) {
			deliver(a, rampObs(i));
			deliver(b, rampObs(i));
		}
		await flush();
		expect(heapLines(a).map((l) => l.event)).toEqual(["open", "resolved"]);
		expect(heapLines(b)).toEqual(heapLines(a));
		expect(lines(b)).toEqual(lines(a));
		expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
	});
});
