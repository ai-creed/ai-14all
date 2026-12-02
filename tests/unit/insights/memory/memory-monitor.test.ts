import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markerObservation } from "../../../../services/insights/memory/assemble-sample.js";
import type { FootprintOutcome } from "../../../../services/insights/memory/footprint-probe.js";
import { listFindings } from "../../../../services/insights/memory/findings-store.js";
import { createMemoryMonitor } from "../../../../services/insights/memory/memory-monitor.js";
import type {
	AppMemory,
	AppMemoryAgg,
	AppMemoryWindow,
} from "../../../../services/insights/memory/memory-payloads.js";
import { memorySeries } from "../../../../services/insights/memory/memory-queries.js";
import { memoryRewrites } from "../../../../services/insights/memory/memory-revision.js";
import type { MemoryStatus } from "../../../../services/insights/memory/rule-engine.js";
import { thinMemory } from "../../../../services/insights/memory/thinning.js";
import {
	insertObservation,
	type ObservationInput,
} from "../../../../services/insights/store/observations.js";
import { migrate } from "../../../../services/insights/store/schema.js";
import { mirrorRecord, sampleFixture } from "./fixtures.js";

const T0 = 1_700_000_000_000;
const S = 30_000;
const MB = 1024 * 1024;
const DAY = 86_400_000;

type Monitor = ReturnType<typeof createMemoryMonitor>;
type Line = Record<string, unknown> & { event: string; ts: number };

let logsDir: string;

beforeEach(() => {
	logsDir = mkdtempSync(join(tmpdir(), "memory-monitor-"));
});

afterEach(() => {
	rmSync(logsDir, { recursive: true, force: true });
});

function freshDb(): Database.Database {
	const d = new Database(":memory:");
	migrate(d);
	return d;
}

interface Harness {
	db: Database.Database;
	monitor: Monitor;
	posts: MemoryStatus[];
	probes: number[][];
	clock: { now: number };
}

function harness(
	opts: {
		db?: Database.Database;
		logs?: string;
		footprint?: (pids: number[]) => FootprintOutcome;
	} = {},
): Harness {
	const db = opts.db ?? freshDb();
	const posts: MemoryStatus[] = [];
	const probes: number[][] = [];
	const clock = { now: T0 };
	const monitor = createMemoryMonitor({
		db,
		logsDir: opts.logs ?? logsDir,
		now: () => clock.now,
		runFootprint: async (pids: number[]) => {
			probes.push(pids);
			return opts.footprint ? opts.footprint(pids) : { ok: true, results: [] };
		},
		post: (msg) => posts.push(msg.status),
	});
	monitor.boot();
	return { db, monitor, posts, probes, clock };
}

function sampleObs(
	run: string,
	ts: number,
	sample: AppMemory,
): ObservationInput {
	return {
		eventId: `mem_${run}_${ts}`,
		kind: "app.memory",
		source: "app",
		origin: "app-managed",
		tsPrecision: "exact",
		eventTs: ts,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 0,
		subjectId: null,
		appRunId: run,
		payload: sample,
	};
}

/** Mirrors the worker core: ingest inside the transaction, apply after commit. */
function deliver(h: Harness, obs: ObservationInput): boolean {
	const wrote = h.db.transaction(() =>
		h.monitor.ingest(obs) ? insertObservation(h.db, obs) : false,
	)();
	h.monitor.apply(obs, wrote);
	return wrote;
}

function feed(h: Harness, run: string, ts: number, sample: AppMemory): void {
	deliver(h, sampleObs(run, ts, sample));
}

const orphanSample = (): AppMemory =>
	sampleFixture({
		mainMirrors: [mirrorRecord({ live: false, adopted: false })],
	});

const cleanSample = (): AppMemory => sampleFixture();

function heapSample(heapUsed: number): AppMemory {
	const base = sampleFixture();
	return sampleFixture({ main: { ...base.main, heapUsed } });
}

/** 40 MB/h main heap rise (a 20 MB dip keeps r² high), evaluated at the sample's offset from T0. */
const heapAt = (ts: number) =>
	Math.round(100 * MB + (40 * MB * (ts - T0)) / 3_600_000);

function feedHeapRamp(h: Harness, run: string, count: number): void {
	for (let i = 0; i < count; i += 1) {
		const ts = T0 + i * S;
		feed(h, run, ts, heapSample(heapAt(ts)));
	}
}

function windows(db: Database.Database, run: string): AppMemoryWindow[] {
	return (
		db
			.prepare(
				"SELECT payload FROM observations WHERE kind = 'app.memory.window' AND app_run_id = ?",
			)
			.all(run) as { payload: string }[]
	)
		.map((r) => JSON.parse(r.payload) as AppMemoryWindow)
		.sort((a, b) => a.windowIndex - b.windowIndex);
}

function windowRow(db: Database.Database, run: string, index: number): string {
	return (
		db
			.prepare("SELECT payload FROM observations WHERE event_id = ?")
			.get(`memwin_${run}_${index}`) as { payload: string }
	).payload;
}

function lines(dir = logsDir): Line[] {
	try {
		return readFileSync(join(dir, "memory-warnings.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((l) => JSON.parse(l) as Line);
	} catch {
		return [];
	}
}

function trendEvidence(
	db: Database.Database,
	run: string,
): Record<string, unknown> {
	const f = listFindings(db, run).find(
		(x) => x.rule === "heap-trend" && x.process === "main",
	);
	expect(f).toBeDefined();
	return f!.evidence;
}

const flush = () => new Promise((r) => setImmediate(r));

describe("createMemoryMonitor — exactly-once application", () => {
	it("does not re-apply a duplicate delivery", () => {
		const h = harness();
		feed(h, "A", T0, orphanSample());
		feed(h, "A", T0 + S, orphanSample());
		expect(deliver(h, sampleObs("A", T0 + S, orphanSample()))).toBe(false);
		expect(listFindings(h.db, "A")).toHaveLength(0);

		feed(h, "A", T0 + 2 * S, orphanSample());
		const opens = lines().filter((l) => l.event === "open");
		expect(opens).toHaveLength(1);
		expect(listFindings(h.db, "A")).toHaveLength(1);

		deliver(h, markerObservation("app.memory.suspend", T0 + 2 * S + 1, "A"));
		expect(windows(h.db, "A").map((w) => w.samples)).toEqual([3]);
	});

	it("merges a unique late minimum into its window once and changes the fit", () => {
		const h = harness();
		const controlLogs = mkdtempSync(join(tmpdir(), "memory-monitor-control-"));
		const control = harness({ logs: controlLogs });
		feedHeapRamp(h, "A", 721);
		feedHeapRamp(control, "A", 721);
		expect(windows(h.db, "A")).toHaveLength(36);
		const w30 = windows(h.db, "A")[30];
		const lateTs = w30.tsStart + 15_000;

		feed(h, "A", lateTs, heapSample(w30.main.heapUsedMin - 20 * MB));
		const merged = windows(h.db, "A")[30];
		expect(merged.main.heapUsedMin).toBe(w30.main.heapUsedMin - 20 * MB);
		expect(merged.sampleTs).toContain(lateTs);
		expect(merged.samples).toBe(w30.samples + 1);

		const next = T0 + 721 * S;
		feed(h, "A", next, heapSample(heapAt(next)));
		feed(control, "A", next, heapSample(heapAt(next)));
		const slope = trendEvidence(h.db, "A").slopeMBPerH;
		expect(slope).not.toBe(trendEvidence(control.db, "A").slopeMBPerH);

		const row = windowRow(h.db, "A", 30);
		const evidence = trendEvidence(h.db, "A");
		expect(
			deliver(
				h,
				sampleObs("A", lateTs, heapSample(w30.main.heapUsedMin - 20 * MB)),
			),
		).toBe(false);
		expect(windowRow(h.db, "A", 30)).toBe(row);
		expect(trendEvidence(h.db, "A")).toEqual(evidence);

		// restart preserves the correction
		const rebooted = harness({ db: h.db });
		expect(windows(h.db, "A")[30].main.heapUsedMin).toBe(
			merged.main.heapUsedMin,
		);
		const after = T0 + 722 * S;
		feed(rebooted, "A", after, heapSample(heapAt(after)));
		expect(trendEvidence(h.db, "A").slopeMBPerH).toBeCloseTo(
			slope as number,
			9,
		);
		const all = windows(h.db, "A").flatMap((w) => w.sampleTs);
		expect(all.filter((ts) => ts === lateTs)).toHaveLength(1);
		expect(new Set(all).size).toBe(all.length);
		expect(lines().filter((l) => l.event === "open")).toHaveLength(1);
		rmSync(controlLogs, { recursive: true, force: true });
	});

	it("records a rewrite only when a late sample changes a stored window", () => {
		const h = harness();
		for (let i = 0; i < 25; i += 1) feed(h, "A", T0 + i * S, cleanSample());
		expect(windows(h.db, "A")).toHaveLength(1);
		expect(memoryRewrites(h.db, "A")).toBe(0);

		feed(h, "A", T0 + 15_000, cleanSample());
		expect(windows(h.db, "A")[0].sampleTs).toContain(T0 + 15_000);
		expect(memoryRewrites(h.db, "A")).toBe(1);
	});

	it("opens when a late sample completes the orphan streak", () => {
		const h = harness();
		const resumed = T0 + 120_000; // > 90 s after T0: a gap resets the streak
		feed(h, "A", T0, orphanSample());
		feed(h, "A", resumed, orphanSample());
		feed(h, "A", resumed + 60_000, orphanSample());
		expect(lines().filter((l) => l.event === "open")).toHaveLength(0);

		feed(h, "A", resumed + 30_000, orphanSample());
		const opens = lines().filter((l) => l.event === "open");
		expect(opens).toHaveLength(1);
		expect(opens[0].ts).toBe(resumed + 60_000);
		expect(listFindings(h.db, "A")[0].firstSeen).toBe(resumed);

		for (const ts of [resumed, resumed + 30_000, resumed + 60_000]) {
			expect(deliver(h, sampleObs("A", ts, orphanSample()))).toBe(false);
		}
		feed(h, "A", resumed + 90_000, orphanSample());
		expect(lines().filter((l) => l.event === "open")).toHaveLength(1);
	});

	it("recomputes gap flags when a late sample fills a gap", () => {
		const h = harness();
		feed(h, "A", T0, orphanSample());
		feed(h, "A", T0 + 120_000, orphanSample());
		expect(lines().filter((l) => l.event === "open")).toHaveLength(0);
		feed(h, "A", T0 + 60_000, orphanSample());
		expect(lines().filter((l) => l.event === "open")).toHaveLength(1);
		feed(h, "A", T0 + 150_000, orphanSample());

		expect(lines().filter((l) => l.event === "open")).toHaveLength(1);
		expect(listFindings(h.db, "A")[0].firstSeen).toBe(T0);
	});

	it("recovers from a throw in apply by rebooting before the next apply", () => {
		const h = harness();
		for (let i = 0; i < 4; i += 1) feed(h, "A", T0 + i * S, cleanSample());
		h.db.exec(`CREATE TRIGGER fail_win BEFORE INSERT ON observations
			WHEN NEW.kind = 'app.memory.window'
			BEGIN SELECT RAISE(ABORT, 'forced'); END`);
		const fifth = T0 + 10 * S; // a gap closes the first window
		expect(() => feed(h, "A", fifth, cleanSample())).toThrow(/forced/);
		h.db.exec("DROP TRIGGER fail_win");

		feed(h, "A", fifth + S, cleanSample());
		deliver(h, markerObservation("app.memory.suspend", fifth + S + 1, "A"));

		const ws = windows(h.db, "A");
		expect(ws.map((w) => w.sampleTs.length)).toEqual([4, 2]);
		const all = ws.flatMap((w) => w.sampleTs);
		expect(all.filter((ts) => ts === fifth)).toHaveLength(1);
	});

	it("continues after a throw without a duplicate open", () => {
		const h = harness();
		for (let i = 0; i < 3; i += 1) feed(h, "A", T0 + i * S, orphanSample());
		expect(lines().filter((l) => l.event === "open")).toHaveLength(1);
		h.db.exec(`CREATE TRIGGER fail_find BEFORE INSERT ON memory_findings
			BEGIN SELECT RAISE(ABORT, 'forced'); END`);
		expect(() => feed(h, "A", T0 + 3 * S, orphanSample())).toThrow(/forced/);
		h.db.exec("DROP TRIGGER fail_find");

		for (let i = 4; i < 8; i += 1) feed(h, "A", T0 + i * S, orphanSample());
		expect(lines().filter((l) => l.event === "open")).toHaveLength(1);
		expect(listFindings(h.db, "A")).toHaveLength(1);
		expect(listFindings(h.db, "A")[0].state).toBe("open");
	});

	it("reports a sample already in an aggregate as represented", () => {
		const h = harness();
		const old = T0 - 2 * DAY;
		insertObservation(h.db, sampleObs("A", old, cleanSample()));
		thinMemory(h.db, T0, () => new Map());

		expect(h.monitor.ingest(sampleObs("A", old, cleanSample()))).toBe(false);
		expect(h.monitor.ingest(sampleObs("A", old + S, cleanSample()))).toBe(true);
	});
});

describe("createMemoryMonitor — lifecycle", () => {
	it("resolves a crashed run's findings after persisting its partial window", () => {
		const h = harness();
		for (let i = 0; i < 3; i += 1) feed(h, "A", T0 + i * S, orphanSample());
		const bTs = T0 + 10 * S;
		feed(h, "B", bTs, cleanSample());

		const resolved = lines().filter((l) => l.event === "resolved");
		expect(resolved).toHaveLength(1);
		expect(resolved[0]).toMatchObject({ appRunId: "A", ts: bTs });
		expect(listFindings(h.db, "A")[0].state).toBe("resolved");
		expect(windows(h.db, "A").map((w) => [w.samples, w.partial])).toEqual([
			[3, true],
		]);
	});

	it("resolves findings at an ended run on boot", () => {
		const first = harness();
		for (let i = 0; i < 3; i += 1) {
			feed(first, "A", T0 + i * S, orphanSample());
		}
		insertObservation(first.db, sampleObs("B", T0 + 10 * S, cleanSample()));

		harness({ db: first.db });
		expect(listFindings(first.db, "A")[0].state).toBe("resolved");
		expect(lines().filter((l) => l.event === "resolved")).toHaveLength(1);
		expect(windows(first.db, "A").map((w) => w.samples)).toEqual([3]);
	});

	it("logs the caller-side ts on resolve, not lastSeen", () => {
		const h = harness();
		for (let i = 0; i < 3; i += 1) feed(h, "A", T0 + i * S, orphanSample());
		feed(h, "A", T0 + 3 * S, cleanSample());

		const resolved = lines().find((l) => l.event === "resolved");
		const finding = listFindings(h.db, "A")[0];
		expect(resolved?.ts).toBe(T0 + 3 * S);
		expect(finding.lastSeen).toBe(T0 + 2 * S);
		expect(resolved?.ts).not.toBe(finding.lastSeen);
	});

	it("resolves open findings at a run-end marker", () => {
		const h = harness();
		for (let i = 0; i < 3; i += 1) feed(h, "A", T0 + i * S, orphanSample());
		deliver(h, markerObservation("app.memory.run-end", T0 + 3 * S, "A"));

		expect(lines().filter((l) => l.event === "resolved")).toMatchObject([
			{ ts: T0 + 3 * S },
		]);
		expect(windows(h.db, "A").map((w) => w.samples)).toEqual([3]);
	});

	it("keeps an acknowledgement through later samples", () => {
		const h = harness();
		for (let i = 0; i < 3; i += 1) feed(h, "A", T0 + i * S, orphanSample());
		const id = listFindings(h.db, "A")[0].findingId;
		h.clock.now = T0 + 100_000;
		h.monitor.ack(id);
		for (let i = 3; i < 6; i += 1) feed(h, "A", T0 + i * S, orphanSample());

		expect(listFindings(h.db, "A")[0].acknowledgedAt).toBe(T0 + 100_000);
		expect(h.posts.at(-1)?.unacked.critical).toBe(0);
		expect(h.posts.at(-1)?.open.critical).toBe(1);
		expect(lines().filter((l) => l.event === "acknowledged")).toMatchObject([
			{ ts: T0 + 100_000, findingId: id },
		]);
	});

	it("posts memoryStatus only when it changes", () => {
		const h = harness();
		expect(h.posts).toHaveLength(1);
		for (let i = 0; i < 5; i += 1) feed(h, "A", T0 + i * S, cleanSample());
		expect(h.posts).toHaveLength(1);
		for (let i = 5; i < 10; i += 1) feed(h, "A", T0 + i * S, orphanSample());
		expect(h.posts).toHaveLength(2);
		expect(h.posts[1].level).toBe("critical");
		feed(h, "A", T0 + 10 * S, cleanSample());
		expect(h.posts).toHaveLength(3);
		expect(h.posts[2].level).toBeNull();
	});
});

describe("createMemoryMonitor — footprint", () => {
	it("probes every 5 minutes with the GPU and helper pids", async () => {
		const h = harness();
		const sample = sampleFixture({
			processes: [
				...cleanSample().processes,
				{
					pid: 300,
					type: "GPU",
					serviceName: null,
					creationTime: 3_000,
					workingSetBytes: 50_000_000,
				},
			],
		});
		for (let i = 0; i < 20; i += 1) feed(h, "A", T0 + i * S, sample);
		await flush();
		expect(h.probes).toEqual([[300], [300]]);
	});

	it("logs one monitor line per run for failing probes", async () => {
		const h = harness({ footprint: () => ({ ok: false, reason: "failed" }) });
		for (let i = 0; i < 20; i += 1) {
			feed(h, "A", T0 + i * S, cleanSample());
			await flush();
		}
		feed(h, "B", T0 + 30 * S, cleanSample());
		await flush();

		const monitors = lines().filter((l) => l.event === "monitor");
		expect(monitors.map((l) => l.appRunId)).toEqual(["A", "B"]);
		expect(monitors[0]).toMatchObject({ detail: { source: "footprint" } });
	});

	it("drops a carried footprint when its pid is reused", async () => {
		const gpu = (creationTime: number) =>
			sampleFixture({
				processes: [
					...cleanSample().processes,
					{
						pid: 300,
						type: "GPU",
						serviceName: null,
						creationTime,
						workingSetBytes: 50_000_000,
					},
				],
			});
		const h = harness({
			footprint: () => ({
				ok: true,
				results: [{ pid: 300, footprintBytes: 1_000_000_000 }],
			}),
		});
		const step = (ts: number, s: AppMemory) => {
			feed(h, "A", ts, s);
			deliver(h, markerObservation("app.memory.suspend", ts + 1, "A"));
		};
		step(T0, gpu(3_000));
		await flush();
		step(T0 + 60_000, gpu(3_000));
		step(T0 + 120_000, gpu(9_999));

		const means = windows(h.db, "A").map((w) => w.ruleTotalMean);
		expect(means[1] - means[0]).toBe(1_000_000_000);
		expect(means[2]).toBe(means[0]);
	});

	it("shows the same value and label for a probed sample before and after thinning", async () => {
		const sample = sampleFixture({
			processes: [
				...cleanSample().processes,
				{
					pid: 300,
					type: "GPU",
					serviceName: null,
					creationTime: 3_000,
					workingSetBytes: 50_000_000,
				},
			],
		});
		const h = harness({
			footprint: () => ({
				ok: true,
				results: [{ pid: 300, footprintBytes: 20_000_000 }],
			}),
		});
		feed(h, "A", T0, sample);
		await flush();
		const view = (now: number) => {
			const [p] = memorySeries(h.db, "A", "run", now).points;
			return { total: p.total, gpu: p.series.gpu };
		};
		const raw = view(T0);
		h.clock.now = T0 + 2 * DAY;
		h.monitor.hourly();

		expect(raw).toEqual({
			total: 500_000_000,
			gpu: { bytes: 50_000_000, label: "approximate" },
		});
		expect(view(h.clock.now)).toEqual(raw);
	});

	it("thins a reused pid with its own working set, not the old footprint", async () => {
		const gpu = (creationTime: number) =>
			sampleFixture({
				processes: [
					...cleanSample().processes,
					{
						pid: 300,
						type: "GPU",
						serviceName: null,
						creationTime,
						workingSetBytes: 50_000_000,
					},
				],
			});
		const h = harness({
			footprint: () => ({
				ok: true,
				results: [{ pid: 300, footprintBytes: 1_000_000_000 }],
			}),
		});
		feed(h, "A", T0, gpu(3_000));
		await flush();
		feed(h, "A", T0 + S, gpu(9_999));
		h.clock.now = T0 + 2 * DAY;
		h.monitor.hourly();

		const agg = JSON.parse(
			(
				h.db
					.prepare(
						"SELECT payload FROM observations WHERE kind = 'app.memory.agg'",
					)
					.get() as { payload: string }
			).payload,
		) as AppMemoryAgg;
		expect(agg.samples).toBe(2);
		expect(agg.totals.total.max).toBe(500_000_000);
		expect(agg.series.gpu).toMatchObject({
			max: 50_000_000,
			measured: false,
		});
	});
});

describe("createMemoryMonitor — maintenance", () => {
	it("thins raw samples hourly", () => {
		const h = harness();
		feed(h, "A", T0, cleanSample());
		h.clock.now = T0 + 2 * DAY;
		h.monitor.hourly();
		const kinds = h.db
			.prepare("SELECT kind FROM observations WHERE app_run_id = 'A'")
			.all() as { kind: string }[];
		expect(kinds.map((k) => k.kind)).toContain("app.memory.agg");
		expect(kinds.map((k) => k.kind)).not.toContain("app.memory");
	});

	it("logs monitor details", () => {
		const h = harness();
		feed(h, "A", T0, cleanSample());
		h.monitor.monitor({ source: "sampler", message: "slow tick", ms: 25 });

		expect(lines()).toMatchObject([
			{ event: "monitor", appRunId: "A", detail: { source: "sampler" } },
		]);
	});

	it("keeps a seeded finding open through samples until acknowledged", () => {
		const h = harness();
		feed(h, "A", T0, cleanSample());
		h.monitor.seedFindingForTest();
		expect(h.posts.at(-1)?.level).toBe("critical");
		for (let i = 1; i <= 3; i += 1) feed(h, "A", T0 + i * S, cleanSample());
		const rebooted = harness({ db: h.db });
		for (let i = 4; i <= 5; i += 1) {
			feed(rebooted, "A", T0 + i * S, cleanSample());
		}

		const [seeded] = listFindings(h.db, "A");
		expect(seeded.state).toBe("open");
		expect(rebooted.posts.at(-1)).toMatchObject({
			level: "critical",
			unacked: { critical: 1 },
		});

		rebooted.clock.now = T0 + 10 * S;
		rebooted.monitor.ack(seeded.findingId);
		expect(rebooted.posts.at(-1)).toMatchObject({
			level: null,
			open: { critical: 1 },
		});
		expect(listFindings(h.db, "A")[0].acknowledgedAt).toBe(T0 + 10 * S);
		expect(lines().map((l) => l.event)).toEqual(["open", "acknowledged"]);

		deliver(
			rebooted,
			markerObservation("app.memory.run-end", T0 + 11 * S, "A"),
		);
		expect(listFindings(h.db, "A")[0].state).toBe("resolved");
	});

	it("logs a monitor line when storing a probe result fails", async () => {
		const h = harness();
		h.db.exec(`CREATE TRIGGER fail_fp BEFORE INSERT ON observations
			WHEN NEW.kind = 'app.memory.footprint'
			BEGIN SELECT RAISE(ABORT, 'forced'); END`);
		feed(h, "A", T0, cleanSample());
		await flush();

		expect(lines()).toMatchObject([
			{ event: "monitor", appRunId: "A", detail: { source: "footprint" } },
		]);
	});
});
