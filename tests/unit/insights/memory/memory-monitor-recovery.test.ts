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
import { rendererPartFixture, sampleFixture } from "./fixtures.js";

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

/** Makes the next `fail` prepares of SQL starting with `prefix` throw. */
function failPrepare(db: Database.Database, prefix: string, fail = 1) {
	const prepare = db.prepare.bind(db);
	db.prepare = ((sql: string) => {
		if (fail > 0 && sql.trimStart().startsWith(prefix)) {
			fail -= 1;
			throw new Error(`injected: ${prefix}`);
		}
		return prepare(sql);
	}) as typeof db.prepare;
	/** Restores `prepare`; returns how many injected failures went unused. */
	return () => {
		db.prepare = prepare;
		return fail;
	};
}

const monitorMessages = (w: Worker) =>
	lines(w)
		.filter((l) => l.event === "monitor")
		.map((l) => (l.detail as { message: string }).message);

const transitions = (w: Worker) =>
	lines(w).filter((l) => l.event !== "monitor");
/** Every window ts, so a sample held twice or not at all shows. */
const windowTs = (w: Worker) =>
	windows(w.db)
		.flatMap((x) => x.sampleTs)
		.sort((x, y) => x - y);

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

/** Sample `i` with renderer evidence: `term-2` expected but missing when `mismatch`. */
function rendererObs(
	i: number,
	opts: { mismatch: boolean; stale: boolean },
): ObservationInput {
	const expected = [
		{ terminalSessionId: "term-1", processSessionId: "proc-1" },
	];
	if (opts.mismatch) {
		expected.push({ terminalSessionId: "term-2", processSessionId: "proc-2" });
	}
	return {
		...rampObs(i),
		payload: sampleFixture({
			rendererStale: opts.stale,
			mainWindow: rendererPartFixture({ expected }),
		}),
	};
}

const mismatchLines = (w: Worker) =>
	lines(w).filter(
		(l) => l.rule === "count-mismatch" && l.process === "renderer",
	);

describe("createMemoryMonitor — restart after a renderer pause longer than the replay span", () => {
	const STALE = 240; // 2 h of stale 30-s samples, no gap

	/** Delivers `phases` to both workers, rebooting `b` before the last phase. */
	function paired(
		phases: Array<{ n: number; mismatch: boolean; stale: boolean }>,
	) {
		const a = startWorker();
		let b = startWorker();
		let i = 0;
		phases.forEach((phase, p) => {
			if (p === phases.length - 1) b = startWorker(b);
			for (let k = 0; k < phase.n; k += 1, i += 1) {
				deliver(a, rendererObs(i, phase));
				deliver(b, rendererObs(i, phase));
			}
		});
		return { a, b, lastTs: T0 + (i - 1) * S };
	}

	it("keeps a paused count-mismatch streak: both open at the same sample", async () => {
		const { a, b, lastTs } = paired([
			{ n: 19, mismatch: true, stale: false }, // 9 evaluated minutes
			{ n: STALE, mismatch: true, stale: true },
			{ n: 2, mismatch: true, stale: false }, // 1 fresh minute
		]);
		await flush();
		expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
			["open", lastTs],
		]);
		expect(mismatchLines(b)).toEqual(mismatchLines(a));
		expect(lines(b)).toEqual(lines(a));
		expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
	});

	it("keeps a paused false timer: both resolve at the same sample", async () => {
		const { a, b, lastTs } = paired([
			{ n: 21, mismatch: true, stale: false }, // opens at 10 min
			{ n: 59, mismatch: false, stale: false }, // 29 false minutes
			{ n: STALE, mismatch: false, stale: true },
			{ n: 2, mismatch: false, stale: false }, // 1 fresh minute
		]);
		await flush();
		expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
			["open", T0 + 20 * S],
			["resolved", lastTs],
		]);
		expect(mismatchLines(b)).toEqual(mismatchLines(a));
		expect(lines(b)).toEqual(lines(a));
		expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
	});

	/**
	 * 9 fresh mismatch minutes, then a stale pause holding one fresh sample
	 * that arrives late (before the pivot checkpoint, inside the replay span),
	 * then fresh samples: the late sample's 30 s complete the 10 minutes at
	 * the first fresh sample. The pause ends in a later window than the pivot,
	 * so a boot cannot recover the late sample from the in-progress window.
	 * `b` reaches the restart via `lateInto`; with `second`, a stale sample in
	 * the same window also arrives late, after it.
	 */
	function lateRun(
		lateInto: (
			b: Worker,
			late: ObservationInput,
			second?: ObservationInput,
		) => void,
		second = false,
	) {
		const LATE = 19 + STALE - 25;
		const END = 19 + STALE + 20;
		const lates = second ? [LATE, LATE + 2] : [LATE];
		const phase = (i: number) => ({
			mismatch: true,
			stale: i >= 19 && i < END && i !== LATE,
		});
		const a = startWorker();
		const b0 = startWorker();
		for (let i = 0; i < END; i += 1) {
			if (lates.includes(i)) continue;
			deliver(a, rendererObs(i, phase(i)));
			deliver(b0, rendererObs(i, phase(i)));
		}
		const lateObs = lates.map((i) => rendererObs(i, phase(i)));
		for (const obs of lateObs) deliver(a, obs);
		lateInto(b0, lateObs[0]!, lateObs[1]);
		const b = startWorker(b0);
		for (let i = END; i < END + 2; i += 1) {
			deliver(a, rendererObs(i, phase(i)));
			deliver(b, rendererObs(i, phase(i)));
		}
		return { a, b, openTs: T0 + END * S };
	}

	it("keeps a paused streak through a late sample rebuild", async () => {
		const { a, b, openTs } = lateRun(deliver);
		await flush();
		expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
			["open", openTs],
		]);
		expect(lines(b)).toEqual(lines(a));
		expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
	});

	it("applies a late sample committed but never applied before the restart", async () => {
		const { a, b } = lateRun((b0, late) => {
			b0.db.transaction(() => insertObservation(b0.db, late))();
		});
		await flush();
		expect(mismatchLines(a)).toHaveLength(1);
		expect(lines(b)).toEqual(lines(a));
	});

	it("rebuilds from before a late sample whose engine rebuild threw", async () => {
		const { a, b } = lateRun((b0, late) => {
			const prepare = b0.db.prepare.bind(b0.db);
			b0.db.prepare = ((sql: string) => {
				// The checkpoint lookup runs after the window merge.
				if (sql.includes("json_each")) throw new Error("rebuild failed");
				return prepare(sql);
			}) as typeof b0.db.prepare;
			expect(() => deliver(b0, late)).toThrow("rebuild failed");
			b0.db.prepare = prepare;
		});
		await flush();
		expect(mismatchLines(a)).toHaveLength(1);
		expect(lines(b)).toEqual(lines(a));
	});

	/** Marker and window commit together or not at all. */
	function expectMarkedIffWindowed(w: Worker, lateTs: number): void {
		const row = w.db
			.prepare("SELECT value FROM meta WHERE key = ?")
			.get(`memory_rule_state:${RUN}`) as { value: string };
		const { rebuildFrom } = JSON.parse(row.value) as { rebuildFrom: unknown };
		expect(rebuildFrom === lateTs).toBe(windowTs(w).includes(lateTs));
	}

	it.each([
		{
			when: "its invalidation write failed",
			fail: ["INSERT INTO meta"],
		},
		{
			when: "its window write failed",
			fail: ["UPDATE observations SET payload"],
		},
	])(
		"recovers a late sample once after a restart when $when",
		async ({ fail }) => {
			let lateTs = 0;
			const { a, b, openTs } = lateRun((b0, late) => {
				lateTs = late.eventTs!;
				const restore = fail.map((p) => failPrepare(b0.db, p));
				// Armed behind the merge (the finding's reproduction); the failed
				// transaction stops before any rebuild, so it is never reached.
				const rebuild = failPrepare(b0.db, "SELECT 1 FROM observations o");
				expect(() => deliver(b0, late)).not.toThrow();
				expect(rebuild()).toBe(1);
				for (const r of restore.reverse()) expect(r()).toBe(0);
				expectMarkedIffWindowed(b0, lateTs);
				expect(windowTs(b0)).not.toContain(lateTs);
			});
			await flush();
			expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
				["open", openTs],
			]);
			expect(transitions(b)).toEqual(transitions(a));
			expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
			expect(windowTs(b).filter((ts) => ts === lateTs)).toHaveLength(1);
			expect(windowTs(b)).toEqual(windowTs(a));
		},
	);

	it("never stores a window holding a late sample its stale checkpoint lacks (dirty rebuild)", async () => {
		// A gap at 5..9 shifts windows to start at 10 + 20k, so the 2 h pivot
		// (sample 240) falls inside window [230, 250) and after LATE.
		const LATE = 235;
		const RESTART = 255;
		const END = 29 + STALE + 20;
		const skip = (i: number) => (i >= 5 && i < 10) || i === LATE;
		const phase = (i: number) => ({
			mismatch: true,
			stale: i >= 29 && i < END && i !== LATE,
		});
		const both = (w: Worker[], from: number, to: number) => {
			for (let i = from; i < to; i += 1) {
				if (skip(i)) continue;
				for (const x of w) deliver(x, rendererObs(i, phase(i)));
			}
		};
		const a = startWorker();
		const b0 = startWorker();
		both([a, b0], 0, 246);
		const late = rendererObs(LATE, phase(LATE));
		deliver(a, late);
		b0.db.exec(
			"CREATE TRIGGER meta_fail BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		expect(() => deliver(b0, late)).not.toThrow();
		// The in-progress window holding LATE closes at 250 under the fault.
		both([a, b0], 246, RESTART);
		b0.db.exec("DROP TRIGGER meta_fail");
		const b = startWorker(b0);
		both([a], RESTART, END + 2);
		both([b], RESTART, END + 2);
		await flush();
		expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
			["open", T0 + END * S],
		]);
		expect(transitions(b)).toEqual(transitions(a));
		expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
		expect(windowTs(b).filter((ts) => ts === T0 + LATE * S)).toHaveLength(1);
		expect(windowTs(b)).toEqual(windowTs(a));
		expect(monitorMessages(b)).toContain("window not saved: disk full");
	});

	it("never stores a window holding a late sample a boot fallback merged in memory", async () => {
		let lateTs = 0;
		const { a, b, openTs } = lateRun((b0, late, second) => {
			lateTs = late.eventTs!;
			b0.db.transaction(() => insertObservation(b0.db, late))();
			b0.db.exec(
				"CREATE TRIGGER meta_fail BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
			// Boot cannot mark it, so merges it in memory only.
			const b1 = startWorker(b0);
			expect(windowTs(b1)).not.toContain(lateTs);
			// A second late sample into the same window, still under the fault.
			expect(() => deliver(b1, second!)).not.toThrow();
			expect(windowTs(b1)).not.toContain(lateTs);
			expect(monitorMessages(b1)).toContain(
				"boot windows not saved: disk full",
			);
			b0.db.exec("DROP TRIGGER meta_fail");
		}, true);
		await flush();
		expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
			["open", openTs],
		]);
		expect(transitions(b)).toEqual(transitions(a));
		expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
		expect(windowTs(b).filter((ts) => ts === lateTs)).toHaveLength(1);
		expect(windowTs(b)).toEqual(windowTs(a));
	});

	it.each([
		["threw", []],
		["could not save its marker and threw", ["INSERT INTO meta"]],
	])(
		"recovers a late sample once when the boot that reconciled it %s",
		async (_name, prefixes) => {
			let lateTs = 0;
			const { a, b, openTs } = lateRun((b0, late) => {
				lateTs = late.eventTs!;
				b0.db.transaction(() => insertObservation(b0.db, late))();
				// The restart merges the sample into its window, then its engine
				// rebuild throws; the next restart must still rebuild from before it.
				const restore = [...prefixes, "SELECT 1 FROM observations o"].map((p) =>
					failPrepare(b0.db, p),
				);
				expect(() => startWorker(b0)).toThrow("injected");
				for (const r of restore) r();
				expectMarkedIffWindowed(b0, lateTs);
				expect(windowTs(b0).includes(lateTs)).toBe(prefixes.length === 0);
			});
			await flush();
			expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
				["open", openTs],
			]);
			expect(transitions(b)).toEqual(transitions(a));
			expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
			expect(windowTs(b).filter((ts) => ts === lateTs)).toHaveLength(1);
			expect(windowTs(b)).toEqual(windowTs(a));
		},
	);

	it("a late sample whose open could not be stored still opens after the restart", async () => {
		// 9 fresh min, a pause with fresh sample LATE inside it, then a fresh
		// newest sample: delivered last, LATE completes 10 min at NEWEST.
		const LATE = 19 + STALE - 25;
		const NEWEST = 19 + STALE;
		const phase = (i: number) => ({
			mismatch: true,
			stale: i >= 19 && i < NEWEST && i !== LATE,
		});
		const a = startWorker();
		const b0 = startWorker();
		for (let i = 0; i <= NEWEST; i += 1) {
			if (i === LATE) continue;
			deliver(a, rendererObs(i, phase(i)));
			deliver(b0, rendererObs(i, phase(i)));
		}
		deliver(a, rendererObs(LATE, phase(LATE)));
		expect(mismatchLines(a).map((l) => [l.event, l.ts])).toEqual([
			["open", T0 + NEWEST * S],
		]);
		b0.db.exec(
			"CREATE TRIGGER findings_fail BEFORE INSERT ON memory_findings BEGIN SELECT RAISE(ABORT, 'findings down'); END",
		);
		expect(() => deliver(b0, rendererObs(LATE, phase(LATE)))).toThrow(
			"findings down",
		);
		b0.db.exec("DROP TRIGGER findings_fail");
		const b = startWorker(b0);
		deliver(a, rendererObs(NEWEST + 1, phase(NEWEST + 1)));
		deliver(b, rendererObs(NEWEST + 1, phase(NEWEST + 1)));
		await flush();
		const ids = (w: Worker) =>
			listFindings(w.db, RUN)
				.filter((f) => f.rule === "count-mismatch")
				.map((f) => [f.findingId, f.state, f.firstSeen]);
		expect(ids(b)).toEqual(ids(a));
		expect(mismatchLines(b).map((l) => [l.event, l.ts])).toEqual([
			["open", T0 + (NEWEST + 1) * S],
		]);
	});

	it.each([
		["garbage", "{not json"],
		["an unknown version", JSON.stringify({ v: 2, checkpoints: [] })],
		[
			"a malformed checkpoint",
			JSON.stringify({
				v: 1,
				checkpoints: [
					{ asOfTs: null, streaks: "nope", falseTimers: [], context: {} },
				],
				rebuildFrom: null,
			}),
		],
	])(
		"an unreadable rule-state row (%s) falls back, logs once and keeps analysing",
		async (_name, row) => {
			const w0 = startWorker();
			const fresh = { mismatch: true, stale: false };
			for (let i = 0; i < 5; i += 1) deliver(w0, rendererObs(i, fresh));
			w0.db
				.prepare("UPDATE meta SET value = ? WHERE key = ?")
				.run(row, `memory_rule_state:${RUN}`);
			const w = startWorker(w0);
			for (let i = 5; i <= 21; i += 1) deliver(w, rendererObs(i, fresh));
			await flush();
			expect(mismatchLines(w).map((l) => [l.event, l.ts])).toEqual([
				["open", T0 + 20 * S],
			]);
			const monitor = lines(w).filter((l) => l.event === "monitor");
			expect(monitor).toHaveLength(1);
			expect(monitor[0]!.detail).toMatchObject({ source: "worker" });
		},
	);

	it("boot drops rule state of every run but the open one", () => {
		const w0 = startWorker();
		deliver(w0, rendererObs(0, { mismatch: false, stale: false }));
		w0.db
			.prepare("INSERT INTO meta(key, value) VALUES (?, ?)")
			.run("memory_rule_state:ended-run", "{}");
		startWorker(w0);
		const keys = w0.db
			.prepare("SELECT key FROM meta WHERE key LIKE 'memory_rule_state:%'")
			.all();
		expect(keys).toEqual([{ key: `memory_rule_state:${RUN}` }]);
	});

	it("failed rule-state writes log one monitor line per worker; capture continues through a late sample and a restart", async () => {
		const LATE = 19 + STALE - 25;
		const END = 19 + STALE + 2;
		const phase = (i: number) => ({
			mismatch: true,
			stale: i >= 19 && i < 19 + STALE && i !== LATE,
		});
		const w0 = startWorker();
		w0.db.exec(
			"CREATE TRIGGER meta_fail BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		for (let i = 0; i < END; i += 1) {
			if (i === LATE) continue;
			expect(() => deliver(w0, rendererObs(i, phase(i)))).not.toThrow();
		}
		// Its invalidation marker cannot be saved, so the merge is not committed.
		expect(() => deliver(w0, rendererObs(LATE, phase(LATE)))).not.toThrow();
		const lateTs = T0 + LATE * S;
		const held = (w: Worker) =>
			windows(w.db).flatMap((x) => x.sampleTs.filter((ts) => ts === lateTs));
		expect(held(w0)).toEqual([]);
		const w = startWorker(w0);
		for (let i = END; i < END + 2; i += 1) {
			expect(() => deliver(w, rendererObs(i, phase(i)))).not.toThrow();
		}
		await flush();
		expect(held(w)).toEqual([lateTs]);
		expect(mismatchLines(w).map((l) => l.event)).toEqual(["open"]);
		expect(monitorMessages(w)).toEqual([
			expect.stringMatching(/rule state not saved: disk full/),
			expect.stringMatching(/late sample not merged: disk full/),
			expect.stringMatching(/rule state not saved: disk full/),
		]);
	});
});

describe("createMemoryMonitor — boot fallback before thinning", () => {
	const LATE = 234; // 117 min: inside the closed window [110, 120) min
	const LATE_TS = T0 + LATE * S;
	const CAPTURED = 300; // samples delivered before the late one

	/** The late sample, its main heap far below every window minimum. */
	function lowHeapObs(): ObservationInput {
		const s = sampleAt(LATE * S);
		return {
			...sampleObs(LATE_TS, LATE * S),
			payload: { ...s, main: { ...s.main, heapUsed: 1_000_000 } },
		};
	}

	const rawCount = (w: Worker) =>
		(
			w.db
				.prepare(
					"SELECT COUNT(*) AS n FROM observations WHERE kind = 'app.memory' AND app_run_id = ?",
				)
				.get(RUN) as { n: number }
		).n;
	const lateMin = (w: Worker) =>
		windows(w.db).find((x) => x.sampleTs.includes(LATE_TS))?.main.heapUsedMin;
	const minima = (w: Worker) =>
		windows(w.db).map((x) => [x.tsStart, x.main.heapUsedMin]);

	it("stores the windows a fallback boot reconciled before thinning drops their raw source", async () => {
		const events = sequence().filter((o) => o.eventTs !== LATE_TS);
		const a = startWorker();
		const b0 = startWorker();
		for (const obs of events.slice(0, CAPTURED - 1)) {
			deliver(a, obs);
			deliver(b0, obs);
		}
		deliver(a, lowHeapObs());
		b0.db.transaction(() => insertObservation(b0.db, lowHeapObs()))();
		const restore = failPrepare(b0.db, "INSERT INTO meta");
		const b1 = startWorker(b0);
		expect(restore()).toBe(0);
		expect(monitorMessages(b1)).toContain(
			"boot windows not saved: injected: INSERT INTO meta",
		);

		// Capture continues without a restart, through suspend and resume.
		const resumeAt = events.findIndex((o) => o.kind === "app.memory.resume");
		for (const obs of events.slice(CAPTURED - 1, resumeAt + 1)) {
			deliver(a, obs);
			deliver(b1, obs);
		}
		for (const w of [a, b1]) {
			w.clock.now = RESUME_TS;
			w.monitor.hourly();
		}
		expect(rawCount(b1)).toBe(rawCount(a));
		expect(windows(b1.db).some((x) => x.sampleTs.includes(LATE_TS))).toBe(true);
		for (const obs of events.slice(resumeAt + 1)) {
			deliver(a, obs);
			deliver(b1, obs);
		}
		const b = startWorker(b1);
		const extraAwake = (AWAKE_BEFORE + AWAKE_AFTER) * S;
		const extra = sampleObs(RESUME_TS + AWAKE_AFTER * S, extraAwake);
		deliver(a, extra);
		deliver(b, extra);
		await flush();

		expect(lateMin(a)).toBe(1_000_000);
		expect(lateMin(b)).toBe(1_000_000);
		expect(windowTs(b)).toEqual(windowTs(a));
		expect(minima(b)).toEqual(minima(a));
		expect(
			fitTrend(trendInputs(windows(b.db), extraAwake, "mainHeap")),
		).toEqual(fitTrend(trendInputs(windows(a.db), extraAwake, "mainHeap")));
		expect(listFindings(b.db, RUN)).toEqual(listFindings(a.db, RUN));
	});

	it("defers thinning while boot windows are unsaved, then rebuilds and thins", () => {
		const w0 = startWorker();
		for (const obs of sequence().slice(0, CAPTURED)) {
			if (obs.eventTs !== LATE_TS) deliver(w0, obs);
		}
		w0.db.transaction(() => insertObservation(w0.db, lowHeapObs()))();
		w0.db.exec(
			"CREATE TRIGGER meta_fail BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const w = startWorker(w0);
		expect(monitorMessages(w)).toContain("boot windows not saved: disk full");
		const raw = rawCount(w);
		w.clock.now = T0 + 30 * HOUR;
		w.monitor.hourly();
		w.monitor.hourly();
		expect(rawCount(w)).toBe(raw);
		expect(windowTs(w)).not.toContain(LATE_TS);
		expect(
			monitorMessages(w).filter((m) => m.startsWith("thinning deferred")),
		).toEqual(["thinning deferred: memory windows not saved"]);

		w0.db.exec("DROP TRIGGER meta_fail");
		w.monitor.hourly();
		expect(lateMin(w)).toBe(1_000_000);
		expect(rawCount(w)).toBe(0);
	});
});
