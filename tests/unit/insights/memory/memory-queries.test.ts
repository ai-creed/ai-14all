import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { upsertFinding } from "../../../../services/insights/memory/findings-store.js";
import type {
	AppMemory,
	AppMemoryWindow,
} from "../../../../services/insights/memory/memory-payloads.js";
import {
	memoryFindings,
	memoryRuns,
	memorySeries,
	memoryTypical,
} from "../../../../services/insights/memory/memory-queries.js";
import { noteMemoryRewrite } from "../../../../services/insights/memory/memory-revision.js";
import type { Finding } from "../../../../services/insights/memory/rule-engine.js";
import { thinMemory } from "../../../../services/insights/memory/thinning.js";
import { insertObservation } from "../../../../services/insights/store/observations.js";
import { migrate } from "../../../../services/insights/store/schema.js";
import {
	mirrorRecord,
	rendererPartFixture,
	sampleFixture,
} from "./fixtures.js";

const BUCKET = 1_800_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const GB = 1024 ** 3;
const B0 = 1_700_000_000_000 - (1_700_000_000_000 % BUCKET);
const NOW = B0 + BUCKET + DAY + 600_000;
const RUN = "run-1";
const EST_100x80 = 100 * 80 * 12;

let db: Database.Database;
let seq = 0;

beforeEach(() => {
	db = new Database(":memory:");
	migrate(db);
	seq = 0;
});

function insert(
	kind: string,
	runId: string,
	ts: number,
	payload: Record<string, unknown>,
): void {
	seq += 1;
	insertObservation(db, {
		eventId: `${kind}_${runId}_${ts}_${seq}`,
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
}

function sample(runId: string, ts: number, over: Partial<AppMemory> = {}) {
	insert("app.memory", runId, ts, sampleFixture(over));
}

function marker(kind: string, runId: string, ts: number) {
	insert(`app.memory.${kind}`, runId, ts, { v: 1 });
}

function finding(over: Partial<Finding> = {}): Finding {
	return {
		findingId: `f-${Math.random()}`,
		appRunId: RUN,
		rule: "orphan-terminal",
		process: "main",
		subject: "term-1",
		severity: "critical",
		state: "open",
		firstSeen: 1,
		lastSeen: 2,
		acknowledgedAt: null,
		evidence: {},
		...over,
	};
}

/** A sample holding only `term-2`: `term-1` has been fully released on both sides. */
function onlyTerm2(): Partial<AppMemory> {
	const [entry] = rendererPartFixture().entries!;
	return {
		mainMirrors: [mirrorRecord({ sessionId: "term-2" })],
		mainWindow: rendererPartFixture({
			entries: [{ ...entry, sessionId: "term-2" }],
		}),
	};
}

const GPU = {
	pid: 300,
	type: "GPU",
	serviceName: null,
	creationTime: 3_000,
	workingSetBytes: 50_000_000,
};

describe("memorySeries", () => {
	it("returns an empty series for an unknown run", () => {
		expect(memorySeries(db, "nope", "run", NOW)).toEqual({
			points: [],
			terminals: [],
			baselineBytes: 87_031_808,
			runGrowth: { terminals: 0, notAttributed: 0 },
		});
	});

	it("unions aggregate buckets and raw samples in ts order", () => {
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + 31_000, {
			main: { ...sampleFixture().main, privateBytes: 160_000_000 },
		});
		thinMemory(db, NOW, () => new Map());
		sample(RUN, NOW - 60_000);
		sample(RUN, NOW - 30_000);

		const { points } = memorySeries(db, RUN, "run", NOW);
		expect(points.map((p) => [p.ts, p.aggregated])).toEqual([
			[B0, true],
			[NOW - 60_000, false],
			[NOW - 30_000, false],
		]);
		const [agg, raw] = points;
		expect(agg.total).toBe(455_000_000);
		expect(agg.totalMin).toBe(450_000_000);
		expect(agg.totalMax).toBe(460_000_000);
		expect(agg.series.main).toEqual({
			bytes: 155_000_000,
			label: "measured",
		});
		expect(agg.series.gpu).toBeNull();
		expect(raw.total).toBe(450_000_000);
		expect(raw.terminalsEst).toBe(2 * EST_100x80);
		expect(raw.notAttributed).toBe(450_000_000 - 2 * EST_100x80);
		expect(raw.totalMin).toBeUndefined();
		expect(raw.series.renderer).toEqual({
			bytes: 300_000_000,
			label: "measured",
		});
	});

	it("limits points to the requested range", () => {
		sample(RUN, NOW - 2 * HOUR);
		sample(RUN, NOW - 30 * 60_000);
		expect(memorySeries(db, RUN, "1h", NOW).points.map((p) => p.ts)).toEqual([
			NOW - 30 * 60_000,
		]);
		expect(memorySeries(db, RUN, "24h", NOW).points).toHaveLength(2);
	});

	it("anchors short ranges of an ended run to its end, not to now", () => {
		const END = NOW - 3 * DAY;
		sample(RUN, END - 30 * HOUR);
		sample(RUN, END - 2 * HOUR);
		sample(RUN, END - 30 * 60_000);
		sample(RUN, END - 60_000);
		marker("run-end", RUN, END);
		sample("run-2", NOW - 60_000);
		const ts = (range: "1h" | "24h" | "run") =>
			memorySeries(db, RUN, range, NOW).points.map((p) => p.ts);
		expect(ts("1h")).toEqual([END - 30 * 60_000, END - 60_000]);
		expect(ts("24h")).toEqual([
			END - 2 * HOUR,
			END - 30 * 60_000,
			END - 60_000,
		]);
		expect(ts("run")).toHaveLength(4);
		expect(memorySeries(db, "run-2", "1h", NOW).points).toHaveLength(1);
	});

	it("anchors short ranges of a crashed run to its last sample", () => {
		const LAST = NOW - 3 * DAY;
		sample(RUN, LAST - 2 * HOUR);
		sample(RUN, LAST);
		sample("run-2", NOW - 60_000);
		expect(memorySeries(db, RUN, "1h", NOW).points.map((p) => p.ts)).toEqual([
			LAST,
		]);
	});

	it("gives each point its awake uptime, excluding suspended time", () => {
		const T0 = NOW - 14 * HOUR;
		sample(RUN, T0);
		sample(RUN, T0 + HOUR);
		sample(RUN, T0 + 2 * HOUR - 30_000);
		marker("suspend", RUN, T0 + 2 * HOUR);
		marker("resume", RUN, T0 + 12 * HOUR);
		sample(RUN, T0 + 12 * HOUR + 30_000);
		sample(RUN, T0 + 13 * HOUR);
		const { points } = memorySeries(db, RUN, "run", NOW);
		expect(points.map((p) => p.awakeMs)).toEqual([
			0,
			HOUR,
			2 * HOUR - 30_000,
			2 * HOUR + 30_000,
			3 * HOUR,
		]);
	});

	it("gives an aggregate point the awake uptime at its bucket start", () => {
		sample(RUN, B0 - 60_000);
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + 31_000);
		thinMemory(db, NOW, () => new Map());
		const { points } = memorySeries(db, RUN, "run", NOW);
		expect(points.map((p) => [p.ts, p.awakeMs])).toEqual([
			[B0 - BUCKET, 0],
			[B0, 60_000],
		]);
	});

	it("reports run-wide growth whatever the range", () => {
		const held = (rowsHeld: number, privateBytes: number) => ({
			main: { ...sampleFixture().main, privateBytes },
			mainMirrors: [mirrorRecord({ rowsHeld })],
		});
		sample(RUN, NOW - 10 * HOUR, held(100, 150_000_000));
		sample(RUN, NOW - 2 * HOUR, held(400, 300_000_000));
		sample(RUN, NOW - 30 * 60_000, held(500, 400_000_000));
		const whole = memorySeries(db, RUN, "run", NOW);
		const first = whole.points[0];
		const last = whole.points[whole.points.length - 1];
		const expected = {
			terminals: last.terminalsEst - first.terminalsEst,
			notAttributed: last.notAttributed - first.notAttributed,
		};
		expect(expected.terminals).toBe(400 * 80 * 12);
		expect(expected.notAttributed).not.toBe(0);
		expect(whole.runGrowth).toEqual(expected);
		expect(memorySeries(db, RUN, "1h", NOW).runGrowth).toEqual(expected);
		expect(memorySeries(db, RUN, "24h", NOW).runGrowth).toEqual(expected);
	});

	describe("run-wide growth across thinning", () => {
		const held = (rowsHeld: number, privateBytes: number) => ({
			main: { ...sampleFixture().main, privateBytes },
			mainMirrors: [mirrorRecord({ rowsHeld })],
		});

		it("is the same before and after its endpoints are thinned", () => {
			sample(RUN, B0 - BUCKET + 1_000, held(100, 150_000_000));
			sample(RUN, B0 - BUCKET + 31_000, held(200, 200_000_000));
			sample(RUN, B0 + 1_000, held(500, 250_000_000));
			sample(RUN, B0 + 31_000, held(600, 300_000_000));
			const before = memorySeries(db, RUN, "run", NOW).runGrowth;
			expect(before.terminals).toBe(500 * 80 * 12);
			expect(before.notAttributed).toBe(150_000_000 - 500 * 80 * 12);
			thinMemory(db, NOW, () => new Map());
			const after = memorySeries(db, RUN, "run", NOW);
			expect(after.points.every((p) => p.aggregated)).toBe(true);
			expect(after.runGrowth).toEqual(before);
		});

		it("reports a run wholly inside one aggregate as its within-bucket change", () => {
			sample(RUN, B0 + 1_000, held(100, 150_000_000));
			sample(RUN, B0 + 31_000, held(300, 200_000_000));
			const before = memorySeries(db, RUN, "run", NOW).runGrowth;
			thinMemory(db, NOW, () => new Map());
			const after = memorySeries(db, RUN, "run", NOW);
			expect(after.points).toHaveLength(1);
			expect(after.runGrowth.terminals).toBe(200 * 80 * 12);
			expect(after.runGrowth).toEqual(before);
		});

		it("joins an aggregate first endpoint to a raw last endpoint", () => {
			sample(RUN, B0 + 1_000, held(100, 150_000_000));
			sample(RUN, B0 + 31_000, held(300, 200_000_000));
			sample(RUN, NOW - 60_000, held(700, 400_000_000));
			const before = memorySeries(db, RUN, "run", NOW).runGrowth;
			expect(before.terminals).toBe(600 * 80 * 12);
			thinMemory(db, NOW, () => new Map());
			const after = memorySeries(db, RUN, "run", NOW);
			expect(after.points.map((p) => p.aggregated)).toEqual([true, false]);
			expect(after.runGrowth).toEqual(before);
		});
	});

	it("anchors an open run's short ranges to now", () => {
		sample(RUN, NOW - 3 * DAY);
		expect(memorySeries(db, RUN, "1h", NOW).points).toEqual([]);
	});

	it("labels GPU approximate before the first footprint and measured after", () => {
		const processes = [...sampleFixture().processes, GPU];
		sample(RUN, NOW - 90_000, { processes });
		insert("app.memory.footprint", RUN, NOW - 70_000, {
			v: 1,
			results: [
				{
					pid: 300,
					type: "GPU",
					footprintBytes: 40_000_000,
					creationTime: 3_000,
				},
			],
			failed: false,
		});
		insert("app.memory.footprint", RUN, NOW - 65_000, {
			v: 1,
			results: [],
			failed: true,
		});
		sample(RUN, NOW - 60_000, { processes });

		const { points } = memorySeries(db, RUN, "run", NOW);
		expect(points.map((p) => p.series.gpu)).toEqual([
			{ bytes: 50_000_000, label: "approximate" },
			{ bytes: 40_000_000, label: "measured" },
		]);
		expect(points[1].total).toBe(490_000_000);
	});

	it("labels a reused pid approximate instead of crediting the old footprint", () => {
		sample(RUN, NOW - 90_000, {
			processes: [...sampleFixture().processes, GPU],
		});
		insert("app.memory.footprint", RUN, NOW - 90_000, {
			v: 1,
			results: [
				{ pid: 300, type: "GPU", footprintBytes: GB, creationTime: 3_000 },
			],
			failed: false,
		});
		sample(RUN, NOW - 60_000, {
			processes: [
				...sampleFixture().processes,
				{ ...GPU, creationTime: 9_999 },
			],
		});

		const { points } = memorySeries(db, RUN, "run", NOW);
		expect(points.map((p) => [p.total, p.series.gpu])).toEqual([
			[500_000_000, { bytes: 50_000_000, label: "approximate" }],
			[500_000_000, { bytes: 50_000_000, label: "approximate" }],
		]);
	});

	it("uses only the latest successful probe for a sample", () => {
		const helper = { ...GPU, pid: 400, type: "Utility", creationTime: 4_000 };
		const processes = [...sampleFixture().processes, GPU, helper];
		sample(RUN, NOW - 120_000, { processes });
		insert("app.memory.footprint", RUN, NOW - 120_000, {
			v: 1,
			results: [
				{
					pid: 300,
					type: "GPU",
					footprintBytes: 40_000_000,
					creationTime: 3_000,
				},
				{
					pid: 400,
					type: "Utility",
					footprintBytes: 10_000_000,
					creationTime: 4_000,
				},
			],
			failed: false,
		});
		sample(RUN, NOW - 90_000, { processes });
		insert("app.memory.footprint", RUN, NOW - 90_000, {
			v: 1,
			results: [
				{
					pid: 300,
					type: "GPU",
					footprintBytes: 30_000_000,
					creationTime: 3_000,
				},
			],
			failed: false,
		});
		sample(RUN, NOW - 60_000, { processes });

		const { points } = memorySeries(db, RUN, "run", NOW);
		expect(points[2].series.gpu).toEqual({
			bytes: 30_000_000,
			label: "measured",
		});
		expect(points[2].series.helpers).toEqual({
			bytes: 50_000_000,
			label: "approximate",
		});
	});

	it("computes deltaRun across an aggregated and a raw bucket", () => {
		sample(RUN, B0 + 1_000);
		thinMemory(db, NOW, () => new Map());
		sample(RUN, NOW - 30_000, {
			mainMirrors: [mirrorRecord({ rowsHeld: 200 })],
		});

		const { terminals } = memorySeries(db, RUN, "1h", NOW);
		const main = terminals.find((t) => t.side === "main");
		const renderer = terminals.find((t) => t.side === "renderer");
		expect(main).toMatchObject({
			sessionId: "term-1",
			estLast: 2 * EST_100x80,
			deltaRun: EST_100x80,
			rows: 200,
			state: "live",
		});
		expect(renderer).toMatchObject({
			sessionId: "term-1",
			estLast: EST_100x80,
			deltaRun: 0,
			processSessionId: "proc-1",
			workspaceId: "ws-1",
			worktreeId: "wt-1",
			provider: "claude",
			state: "live",
		});
	});

	it("marks a terminal orphan when an open orphan-terminal finding names it", () => {
		sample(RUN, NOW - 30_000);
		upsertFinding(db, finding());
		upsertFinding(db, finding({ process: "renderer", state: "resolved" }));
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(terminals.find((t) => t.side === "main")?.state).toBe("orphan");
		expect(terminals.find((t) => t.side === "renderer")?.state).toBe("live");
	});

	it("reports a removed or unadopted terminal as exited without an open finding", () => {
		const removed = {
			...sampleFixture().mainWindow!,
			entries: sampleFixture().mainWindow!.entries!.map((e) => ({
				...e,
				removed: true,
			})),
		};
		sample(RUN, NOW - 30_000, {
			mainMirrors: [mirrorRecord({ live: false, adopted: false })],
			mainWindow: removed,
		});
		upsertFinding(db, finding({ state: "resolved" }));
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		// Still present in the newest sample: exited but held.
		expect(terminals.map((t) => [t.side, t.state, t.held])).toEqual([
			["main", "exited", true],
			["renderer", "exited", true],
		]);
	});

	it("reports an aggregate's orphan stateLast as exited without an open finding", () => {
		sample(RUN, B0 + 1_000, {
			mainMirrors: [mirrorRecord({ live: false, adopted: false })],
		});
		thinMemory(db, NOW, () => new Map());
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(terminals.find((t) => t.side === "main")?.state).toBe("exited");
	});

	it("reports a terminal absent from the newest sample as exited with its last observation", () => {
		const gone = {
			mainMirrors: [],
			mainWindow: rendererPartFixture({ entries: [] }),
		};
		sample(RUN, NOW - 90_000);
		sample(RUN, NOW - 60_000, {
			mainMirrors: [mirrorRecord({ rowsHeld: 200 })],
		});
		sample(RUN, NOW - 30_000, gone);
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(terminals.map((t) => [t.side, t.state])).toEqual([
			["main", "exited"],
			["renderer", "exited"],
		]);
		expect(terminals.find((t) => t.side === "main")).toMatchObject({
			estLast: 2 * EST_100x80,
			deltaRun: EST_100x80,
		});
	});

	it("keeps a terminal present in every sample live", () => {
		sample(RUN, NOW - 60_000);
		sample(RUN, NOW - 30_000);
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(terminals.map((t) => t.state)).toEqual(["live", "live"]);
	});

	it("lets an open orphan finding win over absence from the newest sample", () => {
		sample(RUN, NOW - 60_000);
		sample(RUN, NOW - 30_000, { mainMirrors: [] });
		upsertFinding(db, finding());
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(terminals.find((t) => t.side === "main")?.state).toBe("orphan");
		expect(terminals.find((t) => t.side === "renderer")?.state).toBe("live");
	});

	it("reports a terminal absent from the newest aggregate bucket as exited", () => {
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + BUCKET + 1_000, {
			mainMirrors: [],
			mainWindow: rendererPartFixture({ entries: [] }),
		});
		thinMemory(db, NOW + DAY, () => new Map());
		const { points, terminals } = memorySeries(db, RUN, "run", NOW + DAY);
		expect(points.every((p) => p.aggregated)).toBe(true);
		expect(terminals.map((t) => [t.side, t.state])).toEqual([
			["main", "exited"],
			["renderer", "exited"],
		]);
	});

	it("keeps renderer terminals unchanged when the newest sample is renderer-stale", () => {
		sample(RUN, NOW - 60_000);
		sample(RUN, NOW - 30_000, { mainMirrors: [], rendererStale: true });
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(terminals.map((t) => [t.side, t.state, t.held])).toEqual([
			["main", "exited", false],
			["renderer", "live", true],
		]);
	});

	it("keeps a renderer terminal released before a renderer-stale sample not held", () => {
		sample(RUN, NOW - 90_000);
		sample(RUN, NOW - 60_000, {
			mainWindow: rendererPartFixture({ entries: [] }),
		});
		sample(RUN, NOW - 30_000, { rendererStale: true });
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(terminals.map((t) => [t.side, t.state, t.held])).toEqual([
			["main", "live", true],
			["renderer", "exited", false],
		]);
	});

	it("marks a terminal fully released before the newest sample not held, keeping its last estimate", () => {
		sample(RUN, NOW - 60_000, {
			mainMirrors: [mirrorRecord({ rowsHeld: 200 })],
		});
		sample(RUN, NOW - 30_000, onlyTerm2());
		const { terminals } = memorySeries(db, RUN, "run", NOW);
		expect(
			terminals.map((t) => [t.sessionId, t.side, t.state, t.held, t.estLast]),
		).toEqual([
			["term-1", "main", "exited", false, 2 * EST_100x80],
			["term-1", "renderer", "exited", false, EST_100x80],
			["term-2", "main", "live", true, EST_100x80],
			["term-2", "renderer", "live", true, EST_100x80],
		]);
	});

	it("marks a terminal fully released before the newest bucket not held", () => {
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + BUCKET + 1_000, onlyTerm2());
		thinMemory(db, NOW + DAY, () => new Map());
		const { points, terminals } = memorySeries(db, RUN, "run", NOW + DAY);
		expect(points.every((p) => p.aggregated)).toBe(true);
		expect(
			terminals.map((t) => [t.sessionId, t.side, t.state, t.held, t.estLast]),
		).toEqual([
			["term-1", "main", "exited", false, EST_100x80],
			["term-1", "renderer", "exited", false, EST_100x80],
			["term-2", "main", "live", true, EST_100x80],
			["term-2", "renderer", "live", true, EST_100x80],
		]);
	});

	it("keeps an exited terminal still in the newest bucket held", () => {
		const [entry] = rendererPartFixture().entries!;
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + BUCKET + 1_000, {
			mainMirrors: [mirrorRecord({ live: false, adopted: true })],
			mainWindow: rendererPartFixture({
				entries: [{ ...entry, removed: true }],
			}),
		});
		thinMemory(db, NOW + DAY, () => new Map());
		upsertFinding(db, finding({ state: "resolved" }));
		const { terminals } = memorySeries(db, RUN, "run", NOW + DAY);
		expect(terminals.map((t) => [t.side, t.state, t.held])).toEqual([
			["main", "exited", true],
			["renderer", "exited", true],
		]);
	});

	it("keeps renderer terminals unchanged when the newest bucket is renderer-stale", () => {
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + BUCKET + 1_000, { mainMirrors: [], rendererStale: true });
		thinMemory(db, NOW + DAY, () => new Map());
		const { points, terminals } = memorySeries(db, RUN, "run", NOW + DAY);
		expect(points.every((p) => p.aggregated)).toBe(true);
		expect(terminals.map((t) => [t.side, t.state, t.held])).toEqual([
			["main", "exited", false],
			["renderer", "live", true],
		]);
	});

	it("marks an aggregate point renderer-stale when no sample carried a renderer value", () => {
		sample(RUN, B0 + 1_000, { rendererStale: true });
		thinMemory(db, NOW, () => new Map());
		expect(memorySeries(db, RUN, "run", NOW).points[0].rendererStale).toBe(
			true,
		);
	});
});

describe("memoryRuns", () => {
	it("returns [] for an empty store", () => {
		expect(memoryRuns(db, NOW)).toEqual([]);
	});

	it("reports quit, crashed and open runs newest first", () => {
		const Q = NOW - 10 * HOUR;
		sample("run-q", Q);
		sample("run-q", Q + 30_000);
		marker("suspend", "run-q", Q + 60_000);
		marker("resume", "run-q", Q + 60_000 + HOUR);
		sample("run-q", Q + 90_000 + HOUR);
		marker("run-end", "run-q", Q + 2 * HOUR);

		const A = NOW - 5 * HOUR;
		sample("run-a", A);
		sample("run-a", A + 30_000);

		const N = NOW - HOUR;
		sample("run-b", N, {
			main: { ...sampleFixture().main, privateBytes: GB },
		});
		upsertFinding(db, finding({ appRunId: "run-b" }));
		upsertFinding(
			db,
			finding({ appRunId: "run-b", severity: "warning", state: "resolved" }),
		);

		expect(memoryRuns(db, NOW)).toEqual([
			{
				appRunId: "run-b",
				launchedAt: N,
				endedAt: null,
				end: "open",
				awakeMs: 0,
				peakTotal: GB + 300_000_000,
				findings: { critical: 1, warning: 1, notice: 0 },
			},
			{
				appRunId: "run-a",
				launchedAt: A,
				endedAt: A + 30_000,
				end: "crashed",
				awakeMs: 30_000,
				peakTotal: 450_000_000,
				findings: { critical: 0, warning: 0, notice: 0 },
			},
			{
				appRunId: "run-q",
				launchedAt: Q,
				endedAt: Q + 2 * HOUR,
				end: "quit",
				awakeMs: HOUR,
				peakTotal: 450_000_000,
				findings: { critical: 0, warning: 0, notice: 0 },
			},
		]);
	});

	it("takes the peak from aggregate max for thinned buckets", () => {
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + 31_000, {
			main: { ...sampleFixture().main, privateBytes: 160_000_000 },
		});
		thinMemory(db, NOW, () => new Map());
		const [run] = memoryRuns(db, NOW);
		expect(run).toMatchObject({
			launchedAt: B0 + 1_000,
			peakTotal: 460_000_000,
			awakeMs: 30_000,
		});
	});
});

describe("memoryRuns summary cache", () => {
	const privateBytes = (n: number) => ({
		main: { ...sampleFixture().main, privateBytes: n },
	});

	it("refreshes a summarized run when a new sample arrives", () => {
		sample(RUN, NOW - 60_000);
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(450_000_000);
		sample(RUN, NOW - 30_000, privateBytes(GB));
		expect(memoryRuns(db, NOW)[0]).toMatchObject({
			peakTotal: GB + 300_000_000,
			awakeMs: 30_000,
		});
	});

	it("keeps peak and awake time across thinning", () => {
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + 31_000, privateBytes(160_000_000));
		const before = memoryRuns(db, NOW);
		thinMemory(db, NOW, () => new Map());
		expect(memoryRuns(db, NOW)).toEqual(before);
	});

	it("applies a stored footprint to later raw samples' peak", () => {
		const processes = [...sampleFixture().processes, GPU];
		sample(RUN, NOW - 90_000, { processes });
		insert("app.memory.footprint", RUN, NOW - 90_000, {
			v: 1,
			results: [
				{
					pid: 300,
					type: "GPU",
					footprintBytes: 90_000_000,
					creationTime: 3_000,
				},
			],
			failed: false,
		});
		sample(RUN, NOW - 60_000, { processes });
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(540_000_000);
	});

	it("keeps a probe out of the peak of the sample at its own timestamp", () => {
		const processes = [...sampleFixture().processes, GPU];
		sample(RUN, NOW - 90_000, { processes });
		insert("app.memory.footprint", RUN, NOW - 90_000, {
			v: 1,
			results: [
				{ pid: 300, type: "GPU", footprintBytes: 2 * GB, creationTime: 3_000 },
			],
			failed: false,
		});
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(500_000_000);
	});

	it("keeps an old footprint out of the peak of a reused pid", () => {
		sample(RUN, NOW - 90_000, {
			processes: [...sampleFixture().processes, GPU],
		});
		insert("app.memory.footprint", RUN, NOW - 90_000, {
			v: 1,
			results: [
				{ pid: 300, type: "GPU", footprintBytes: 2 * GB, creationTime: 3_000 },
			],
			failed: false,
		});
		sample(RUN, NOW - 60_000, {
			processes: [
				...sampleFixture().processes,
				{ ...GPU, creationTime: 9_999 },
			],
		});
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(500_000_000);
	});

	it("refreshes a cached peak when a late sample is thinned into an existing bucket", () => {
		sample(RUN, B0 + 1_000);
		sample(RUN, B0 + 61_000);
		thinMemory(db, NOW, () => new Map());
		sample(RUN, NOW - 60_000);
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(450_000_000);

		sample(RUN, B0 + 31_000, privateBytes(2 * GB));
		thinMemory(db, NOW, () => new Map());

		const peak = Math.max(
			...memorySeries(db, RUN, "run", NOW).points.map(
				(p) => p.totalMax ?? p.total,
			),
		);
		expect(peak).toBe(2 * GB + 300_000_000);
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(peak);
	});

	it("refreshes cached typical windows when a stored window is rewritten", () => {
		const prior = (n: number) => {
			const id = `prior-${n}`;
			const start = NOW - (10 - n) * 2 * HOUR;
			sample(id, start);
			for (let k = 0; k < 6; k++) {
				insert(
					"app.memory.window",
					id,
					start + (k + 1) * 600_000,
					windowRow(k * 600_000, n * GB),
				);
			}
			marker("run-end", id, start + HOUR);
		};
		for (const n of [1, 2, 3]) prior(n);
		expect(memoryTypical(db, "other", [0])[0]).toMatchObject({
			p75: 2.5 * GB,
		});

		db.prepare(
			`UPDATE observations SET payload = json_set(payload, '$.ruleTotalMean', ?)
			WHERE kind = 'app.memory.window' AND app_run_id = 'prior-3'`,
		).run(5 * GB);
		noteMemoryRewrite(db, "prior-3");

		expect(memoryTypical(db, "other", [0])[0]).toMatchObject({
			p75: 3.5 * GB,
		});
	});

	it("never serves one database's summary for another's run", () => {
		sample(RUN, NOW - 60_000);
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(450_000_000);
		db = new Database(":memory:");
		migrate(db);
		sample(RUN, NOW - 60_000, privateBytes(GB));
		expect(memoryRuns(db, NOW)[0]?.peakTotal).toBe(GB + 300_000_000);
	});

	it("adds a run to the typical baseline once it ends", () => {
		const prior = (n: number, end: boolean) => {
			const id = `prior-${n}`;
			const start = NOW - (10 - n) * 2 * HOUR;
			sample(id, start);
			for (let k = 0; k < 6; k++) {
				insert(
					"app.memory.window",
					id,
					start + (k + 1) * 600_000,
					windowRow(k * 600_000, n * GB),
				);
			}
			if (end) marker("run-end", id, start + HOUR);
		};
		prior(1, true);
		prior(2, true);
		prior(3, false);
		expect(memoryTypical(db, "other", [0])).toEqual([null]);
		marker("run-end", "prior-3", NOW - 7 * 2 * HOUR + HOUR);
		expect(memoryTypical(db, "other", [0])).toEqual([
			{ hour: 0, p25: 1.5 * GB, p75: 2.5 * GB, runs: 3 },
		]);
	});
});

describe("memoryFindings", () => {
	it("lists the run's findings", () => {
		upsertFinding(db, finding({ findingId: "a" }));
		upsertFinding(db, finding({ findingId: "b", appRunId: "other" }));
		expect(memoryFindings(db, RUN).map((f) => f.findingId)).toEqual(["a"]);
	});
});

function windowRow(awakeStart: number, mean: number): AppMemoryWindow {
	return {
		v: 1,
		windowIndex: awakeStart / 600_000,
		awakeStart,
		awakeEnd: awakeStart + 600_000,
		tsStart: 1,
		tsEnd: 2,
		sampleTs: [],
		lastSampleTs: 2,
		samples: 20,
		sampledMs: 600_000,
		partial: false,
		main: { heapUsedMin: 0, terminalsEstLast: 0 },
		renderer: null,
		notAttributedMin: 0,
		ruleTotalMean: mean,
	};
}

describe("memoryTypical", () => {
	it("returns null per hour for an empty store", () => {
		expect(memoryTypical(db, RUN, [0, 1])).toEqual([null, null]);
	});

	it("builds the p25-p75 band from completed prior runs", () => {
		[1, 2, 3].forEach((n) => {
			const id = `prior-${n}`;
			const start = NOW - (10 - n) * 2 * HOUR;
			sample(id, start);
			for (let k = 0; k < 6; k++) {
				insert(
					"app.memory.window",
					id,
					start + (k + 1) * 600_000,
					windowRow(k * 600_000, n * GB),
				);
			}
			marker("run-end", id, start + HOUR);
		});
		sample(RUN, NOW - 60_000);

		expect(memoryTypical(db, RUN, [0, 1])).toEqual([
			{ hour: 0, p25: 1.5 * GB, p75: 2.5 * GB, runs: 3 },
			null,
		]);
	});
});
