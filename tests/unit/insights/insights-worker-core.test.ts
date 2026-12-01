import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { createInsightsWorkerCore } from "../../../services/insights/insights-worker-core.js";
import {
	insertObservation,
	type ObservationInput,
} from "../../../services/insights/store/observations.js";
import {
	listFindings,
	upsertFinding,
} from "../../../services/insights/memory/findings-store.js";
import { createMemoryMonitor } from "../../../services/insights/memory/memory-monitor.js";
import { sampleFixture } from "./memory/fixtures.js";
import { getMeta, setMetaOnce } from "../../../services/insights/store/meta.js";
import { migrate } from "../../../services/insights/store/schema.js";
import type {
	InsightsQuery,
	InsightsWorkerToMain,
} from "../../../services/insights/worker-protocol.js";

function stubReader(collabs: string[] = []) {
	return {
		listCollabIds: () => collabs,
		readAllWorkflows: () => [],
		readSchemaVersion: () => 7,
	};
}

describe("insights worker core", () => {
	it("ticks: emits status with firstCaptureAt and a one-time firstCapture", () => {
		const db = new Database(":memory:");
		migrate(db);
		const posted: InsightsWorkerToMain[] = [];
		const now = 1000;
		// Seed one observation so a tick's write sets first_capture_at deterministically:
		const reader = {
			listCollabIds: () => ["c1"],
			readAllWorkflows: () => [
				{
					workflowId: "wf1",
					collabId: "c1",
					workspaceRoot: "/tmp/repo",
					workflowType: "sdd",
					status: "done",
					haltReason: null,
					createdAt: "2026-07-19T00:00:00Z",
					updatedAt: "2026-07-19T00:01:00Z",
					phases: [],
				},
			],
			readSchemaVersion: () => 7,
		};
		const core = createInsightsWorkerCore({
			db,
			reader,
			now: () => now,
			post: (m) => posted.push(m),
		});
		core.tick();
		const status = posted.find(
			(m): m is Extract<InsightsWorkerToMain, { kind: "status" }> =>
				m.kind === "status",
		);
		expect(status?.status).toEqual({ lastPollAt: now, firstCaptureAt: now });
		expect(posted.filter((m) => m.kind === "firstCapture")).toHaveLength(1);
		core.tick(); // second tick: no second firstCapture
		expect(posted.filter((m) => m.kind === "firstCapture")).toHaveLength(1);
	});

	it("answers a query with whisper runs and acks closeStore", () => {
		const db = new Database(":memory:");
		migrate(db);
		insertObservation(db, {
			eventId: "w1",
			kind: "whisper.workflow",
			source: "whisper-archiver",
			subjectId: "wf1",
			eventTs: 1000,
			tsPrecision: "exact",
			occurredStart: 500,
			occurredEnd: 1000,
			parserVersion: 1,
			schemaVersion: 7,
			ingestedAt: 1,
			repoId: "r",
			workspaceRel: "",
			payload: {
				collab_id: "c1",
				workflow_type: "sdd",
				status: "done",
				halt_reason: null,
				workspace_label: "wt",
			},
		});
		const posted: InsightsWorkerToMain[] = [];
		const core = createInsightsWorkerCore({
			db,
			reader: stubReader(),
			now: () => 1,
			post: (m) => posted.push(m),
		});
		core.handleMessage({
			kind: "query",
			requestId: "q1",
			query: { name: "whisperRuns", range: { fromMs: 0, toMs: 10_000 } },
		});
		const res = posted.find(
			(m): m is Extract<InsightsWorkerToMain, { kind: "queryResult" }> =>
				m.kind === "queryResult",
		);
		expect(res?.requestId).toBe("q1");
		expect(res?.result.runs).toHaveLength(1);

		const closeSpy = vi.spyOn(db, "close");
		core.handleMessage({ kind: "closeStore", requestId: "c1" });
		expect(closeSpy).toHaveBeenCalled();
		expect(
			posted.some((m) => m.kind === "storeClosed" && m.requestId === "c1"),
		).toBe(true);
	});
});

describe("query dispatch: appTimeSeries, coverageAnchors, correlated queryError", () => {
	// Seeds one focused span directly via insertObservation (same fixture
	// pattern the "answers a query with whisper runs" test above uses for
	// whisper.workflow rows).
	function seededCore() {
		const db = new Database(":memory:");
		migrate(db);
		insertObservation(db, {
			eventId: "e1",
			kind: "app.focused",
			source: "app-focus-collector",
			subjectId: "app",
			eventTs: 2000,
			tsPrecision: "exact",
			occurredStart: 1000,
			occurredEnd: 2000,
			parserVersion: 1,
			schemaVersion: 1,
			ingestedAt: 1,
			origin: "n/a",
			appRunId: "run-1",
			repoId: null,
			workspaceRel: null,
			branch: null,
			payload: { reason: "poll" },
		});
		const posted: InsightsWorkerToMain[] = [];
		const core = createInsightsWorkerCore({
			db,
			reader: stubReader(),
			now: () => 1,
			post: (m) => posted.push(m),
		});
		return { db, posted, core };
	}

	it("dispatches appTimeSeries and coverageAnchors as correlated results", () => {
		const { posted, core } = seededCore();
		core.handleMessage({
			kind: "query",
			requestId: "s-1",
			query: { name: "appTimeSeries", bucketEdgesMs: [0, 60_000] },
		});
		core.handleMessage({
			kind: "query",
			requestId: "c-1",
			query: { name: "coverageAnchors" },
		});
		const kinds = posted.map((m) => m.kind);
		expect(kinds).toContain("seriesResult");
		expect(kinds).toContain("anchorsResult");

		const series = posted.find(
			(m): m is Extract<InsightsWorkerToMain, { kind: "seriesResult" }> =>
				m.kind === "seriesResult",
		);
		expect(series?.requestId).toBe("s-1");
		expect(series?.result.buckets).toHaveLength(1);
		expect(series?.result.buckets[0]).toEqual({
			startMs: 0,
			focusedMs: 1000,
			engagedMs: 0,
		});

		const anchors = posted.find(
			(m): m is Extract<InsightsWorkerToMain, { kind: "anchorsResult" }> =>
				m.kind === "anchorsResult",
		);
		expect(anchors?.requestId).toBe("c-1");
		expect(anchors?.result.appRetainedSinceMs).toBe(1000);
	});

	it("a throwing query posts queryError WITH the requestId (never uncorrelated error)", () => {
		const { db, posted, core } = seededCore();
		db.close(); // force any store read in the query handler to throw
		core.handleMessage({
			kind: "query",
			requestId: "q-9",
			query: { name: "whisperRuns", range: { fromMs: 0, toMs: 1 } },
		});
		const err = posted.find(
			(m): m is Extract<InsightsWorkerToMain, { kind: "queryError" }> =>
				m.kind === "queryError",
		);
		expect(err).toBeDefined();
		expect(err?.requestId).toBe("q-9");
		expect(posted.some((m) => m.kind === "error" && m.scope === "query")).toBe(
			false,
		);
	});
});

describe("producerEvent (atomic write, ack after commit)", () => {
	const obs = (id: string, start: number, end: number) => ({
		eventId: id,
		kind: "app.focused",
		source: "app-focus-collector",
		subjectId: "app",
		eventTs: end,
		tsPrecision: "exact" as const,
		occurredStart: start,
		occurredEnd: end,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 0,
		origin: "n/a" as const,
		appRunId: "run-1",
		repoId: null,
		workspaceRel: null,
		branch: null,
		payload: { reason: "poll" },
	});

	// File-backed (not :memory:) with a SEPARATE observer connection. This is what
	// makes "ack only after commit" genuinely observable: the writer connection
	// can see its OWN uncommitted transaction, so snapshotting through it would
	// pass even if `ack` were posted from inside the transaction. An independent
	// connection sees only committed state, so an ack-before-commit implementation
	// snapshots zero rows and fails. WAL lets the observer read without blocking
	// on the writer's open transaction.
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	function core() {
		const dir = mkdtempSync(join(tmpdir(), "iwc-ack-"));
		dirs.push(dir);
		const dbPath = join(dir, "insights.db");
		const db = new Database(dbPath);
		db.pragma("journal_mode = WAL");
		migrate(db);
		const observer = new Database(dbPath, { readonly: true });
		const posted: InsightsWorkerToMain[] = [];
		const atAck: Array<{ rows: number; marker: string | null }> = [];
		const c = createInsightsWorkerCore({
			db,
			reader: {
				listCollabIds: () => [],
				readAllWorkflows: () => [],
				readSchemaVersion: () => 1,
			},
			now: () => 7777,
			post: (m) => {
				posted.push(m);
				if (m.kind === "ack")
					atAck.push({
						rows: (
							observer.prepare("SELECT COUNT(*) c FROM observations").get() as {
								c: number;
							}
						).c,
						marker: getMeta(observer, "first_capture_at"),
					});
			},
		});
		return { db, observer, posted, atAck, c };
	}

	it("inserts once, stamps ingested_at, sets first_capture_at, and acks after commit", () => {
		const { db, posted, c } = core();
		c.handleMessage({
			kind: "producerEvent",
			eventId: "e1",
			observation: obs("e1", 1000, 2000),
		});
		const row = db
			.prepare(
				"SELECT ingested_at, app_run_id FROM observations WHERE event_id='e1'",
			)
			.get() as { ingested_at: number; app_run_id: string };
		expect(row.ingested_at).toBe(7777); // worker insert time, not main's placeholder
		expect(row.app_run_id).toBe("run-1");
		expect(getMeta(db, "first_capture_at")).toBe("7777");
		expect(posted).toContainEqual({ kind: "ack", eventId: "e1" });
	});

	it("replay after a lost ack adds no second row, keeps first_capture_at, and re-acks", () => {
		const { db, posted, c } = core();
		const msg = {
			kind: "producerEvent" as const,
			eventId: "e1",
			observation: obs("e1", 1000, 2000),
		};
		c.handleMessage(msg);
		posted.length = 0;
		c.handleMessage(msg); // the ack was lost — main replays the same event
		expect(
			(db.prepare("SELECT COUNT(*) c FROM observations").get() as { c: number })
				.c,
		).toBe(1);
		expect(getMeta(db, "first_capture_at")).toBe("7777");
		expect(posted).toContainEqual({ kind: "ack", eventId: "e1" });
	});

	it("the ack is posted only AFTER the row and the marker are both COMMITTED (independent connection)", () => {
		const { atAck, c } = core();
		c.handleMessage({
			kind: "producerEvent",
			eventId: "e1",
			observation: obs("e1", 1000, 2000),
		});
		expect(atAck).toHaveLength(1);
		// Observed through a connection that CANNOT see the writer's uncommitted
		// transaction: fails if ack is posted inside the transaction, or if
		// first_capture_at is written in a separate transaction after the ack.
		expect(atAck[0]).toEqual({ rows: 1, marker: "7777" });
	});

	it("rolls the insert back when the metadata write fails — proving ONE transaction — and does not ack", () => {
		const { db, posted, c } = core();
		// Force the in-transaction first_capture_at write to throw AFTER the insert
		// has already been applied inside the same transaction.
		db.exec("DROP TABLE meta");
		c.handleMessage({
			kind: "producerEvent",
			eventId: "e1",
			observation: obs("e1", 1000, 2000),
		});
		// If insert and metadata were separate transactions, the row would survive.
		expect(
			(db.prepare("SELECT COUNT(*) c FROM observations").get() as { c: number })
				.c,
		).toBe(0);
		expect(posted.some((m) => m.kind === "ack")).toBe(false);
		expect(posted.some((m) => m.kind === "error")).toBe(true);
	});

	it("a schema-invalid payload posts an error, writes nothing, and does NOT ack", () => {
		const { db, posted, c } = core();
		c.handleMessage({
			kind: "producerEvent",
			eventId: "bad",
			observation: { ...obs("bad", 1, 2), payload: { reason: "evict" } },
		});
		expect(
			(db.prepare("SELECT COUNT(*) c FROM observations").get() as { c: number })
				.c,
		).toBe(0);
		expect(posted.some((m) => m.kind === "ack")).toBe(false);
		expect(posted.some((m) => m.kind === "error")).toBe(true);
	});

	it("answers an appTime query with the aggregated result", () => {
		const { posted, c } = core();
		c.handleMessage({
			kind: "producerEvent",
			eventId: "e1",
			observation: obs("e1", 1000, 2000),
		});
		c.handleMessage({
			kind: "query",
			requestId: "a-1",
			query: { name: "appTime", range: { fromMs: 0, toMs: 10_000 } },
		});
		expect(posted).toContainEqual({
			kind: "appTimeResult",
			requestId: "a-1",
			result: { focusedMs: 1000, engagedMs: 0, completeness: "unknown" },
		});
	});
});

describe("tick retention cadence (prune on UTC-day rollover)", () => {
	const DAY = 86_400_000;
	const T0 = Date.parse("2026-07-19T12:00:00.000Z");

	// A row 366 days old relative to `nowMs` — expired under 365-day retention
	// from any tick in the test window. Same app.focused shape the producerEvent
	// suite uses, so it passes the strict payload allowlist.
	const expired = (id: string, nowMs: number): ObservationInput => ({
		eventId: id,
		kind: "app.focused",
		source: "app-focus-collector",
		subjectId: "app",
		eventTs: nowMs - 366 * DAY,
		tsPrecision: "exact",
		occurredStart: nowMs - 366 * DAY - 1000,
		occurredEnd: nowMs - 366 * DAY,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 1,
		origin: "n/a",
		appRunId: "run-1",
		repoId: null,
		workspaceRel: null,
		branch: null,
		payload: { reason: "poll" },
	});

	const rows = (db: Database.Database) =>
		(db.prepare("SELECT COUNT(*) c FROM observations").get() as { c: number })
			.c;

	function cadenceCore() {
		const db = new Database(":memory:");
		migrate(db);
		const posted: InsightsWorkerToMain[] = [];
		const clock = { now: T0 };
		const core = createInsightsWorkerCore({
			db,
			reader: stubReader(),
			now: () => clock.now,
			post: (m) => posted.push(m),
		});
		return { db, posted, clock, core };
	}

	it("prunes on the boot tick, skips same-day ticks, prunes again after UTC midnight", () => {
		const { db, clock, core } = cadenceCore();

		insertObservation(db, expired("old-1", clock.now));
		core.tick(); // boot tick: no prior prune day → prunes
		expect(rows(db)).toBe(0);

		insertObservation(db, expired("old-2", clock.now));
		clock.now += 3000;
		core.tick(); // same UTC day → DELETE skipped entirely
		clock.now += 3000;
		core.tick();
		expect(rows(db)).toBe(1);

		clock.now = Date.parse("2026-07-20T00:00:01.000Z"); // rollover
		core.tick();
		expect(rows(db)).toBe(0);
	});

	it("a failed prune posts a tick error and retries on the NEXT tick (marker not advanced)", () => {
		const { db, posted, clock, core } = cadenceCore();

		insertObservation(db, expired("old-1", clock.now));
		// pruneRetention's transaction also deletes from coverage; hiding the
		// table makes the whole prune transaction throw and roll back.
		db.exec("ALTER TABLE coverage RENAME TO coverage_hidden");
		core.tick();
		expect(posted.some((m) => m.kind === "error" && m.scope === "tick")).toBe(
			true,
		);
		expect(rows(db)).toBe(1); // rolled back — nothing half-pruned

		db.exec("ALTER TABLE coverage_hidden RENAME TO coverage");
		clock.now += 3000; // SAME UTC day — only the failure retry allows this prune
		core.tick();
		expect(rows(db)).toBe(0);
	});
});

describe("status is O(1) (E1)", () => {
	function spiedCore() {
		const db = new Database(":memory:");
		migrate(db);
		const listCollabIds = vi.fn((): string[] => []);
		const core = createInsightsWorkerCore({
			db,
			reader: {
				listCollabIds,
				readAllWorkflows: () => [],
				readSchemaVersion: () => 7,
			},
			now: () => 1000,
			post: () => {},
		});
		return { db, listCollabIds, core };
	}

	it("status() makes no reader calls and issues no COUNT(*)", () => {
		const { db, listCollabIds, core } = spiedCore();
		const prepareSpy = vi.spyOn(db, "prepare");
		expect(core.status(null)).toEqual({
			lastPollAt: null,
			firstCaptureAt: null,
		});
		expect(listCollabIds).not.toHaveBeenCalled();
		const sqls = prepareSpy.mock.calls.map((c) => String(c[0]));
		// Not merely "no COUNT(*)": ANY query against observations (COUNT(1),
		// COUNT(event_id), a scan) is the forbidden O(N) work. The only table
		// status() may touch is meta (the first_capture_at PK lookup).
		expect(sqls.some((s) => /observations/i.test(s))).toBe(false);
		expect(sqls.every((s) => /\bmeta\b/i.test(s))).toBe(true);
	});

	it("a tick's only whisper enumeration is the archiver's own", () => {
		const { listCollabIds, core } = spiedCore();
		core.tick();
		expect(listCollabIds).toHaveBeenCalledTimes(1);
	});

	it("a restarted worker re-announces a persisted first_capture_at via status, with no new firstCapture", () => {
		const db = new Database(":memory:");
		migrate(db);
		setMetaOnce(db, "first_capture_at", "555"); // a PRIOR run captured
		const posted: InsightsWorkerToMain[] = [];
		const core = createInsightsWorkerCore({
			db,
			reader: stubReader(),
			now: () => 1000,
			post: (m) => posted.push(m),
		});
		core.tick(); // a fresh core over the existing store = worker restart
		const status = posted.find(
			(m): m is Extract<InsightsWorkerToMain, { kind: "status" }> =>
				m.kind === "status",
		);
		// AC3's "unchanged" clause, end to end on the REAL persisted marker (the
		// host tests only inject fixtures): the restart re-drive channel is the
		// slimmed status message, and the once-only firstCapture must not re-fire.
		expect(status?.status).toEqual({ lastPollAt: 1000, firstCaptureAt: 555 });
		expect(posted.some((m) => m.kind === "firstCapture")).toBe(false);
	});
});

describe("memory monitor integration", () => {
	const HOUR = 3_600_000;
	const T0 = Date.parse("2026-11-30T12:00:00.000Z");

	type Memory = NonNullable<
		Parameters<typeof createInsightsWorkerCore>[0]["memory"]
	>;

	function memoryObs(eventId: string, ts: number): ObservationInput {
		return {
			eventId,
			kind: "app.memory",
			source: "app",
			origin: "app-managed",
			tsPrecision: "exact",
			eventTs: ts,
			parserVersion: 1,
			schemaVersion: 1,
			ingestedAt: 0,
			subjectId: null,
			appRunId: "run-A",
			payload: sampleFixture() as unknown as Record<string, unknown>,
		};
	}

	function stubMemory(overrides: Partial<Record<keyof Memory, unknown>> = {}) {
		const memory = {
			boot: vi.fn(),
			ingest: vi.fn(() => true),
			apply: vi.fn(),
			hourly: vi.fn(),
			ack: vi.fn(),
			monitor: vi.fn(),
			seedFindingForTest: vi.fn(),
			...overrides,
		};
		return memory as unknown as { [K in keyof Memory]: Mock<Memory[K]> };
	}

	function memoryCore(memory: Memory, start = T0) {
		const db = new Database(":memory:");
		migrate(db);
		const posted: InsightsWorkerToMain[] = [];
		const clock = { now: start };
		const core = createInsightsWorkerCore({
			db,
			reader: stubReader(),
			now: () => clock.now,
			post: (m) => posted.push(m),
			memory,
		});
		return { db, posted, clock, core };
	}

	const memoryRows = (db: Database.Database) =>
		(
			db
				.prepare(
					"SELECT COUNT(*) AS n FROM observations WHERE kind = 'app.memory'",
				)
				.get() as { n: number }
		).n;

	it("boots the monitor once at construction", () => {
		const memory = stubMemory();
		memoryCore(memory);
		expect(memory.boot).toHaveBeenCalledTimes(1);
	});

	it("posts one memoryStatus at boot with a real monitor", () => {
		const logs = mkdtempSync(join(tmpdir(), "core-memory-"));
		try {
			const db = new Database(":memory:");
			migrate(db);
			const posted: InsightsWorkerToMain[] = [];
			const memory = createMemoryMonitor({
				db,
				logsDir: logs,
				now: () => T0,
				runFootprint: async () => ({ ok: true, results: [] }),
				post: (m) => posted.push(m),
			});
			createInsightsWorkerCore({
				db,
				reader: stubReader(),
				now: () => T0,
				post: (m) => posted.push(m),
				memory,
			});
			expect(posted.filter((m) => m.kind === "memoryStatus")).toHaveLength(1);
		} finally {
			rmSync(logs, { recursive: true, force: true });
		}
	});

	it("acks an app.memory producerEvent even when apply throws, then posts a memory error", () => {
		const memory = stubMemory({
			apply: vi.fn(() => {
				throw new Error("apply boom");
			}),
		});
		const { db, posted, core } = memoryCore(memory);
		core.handleMessage({
			kind: "producerEvent",
			eventId: "m1",
			observation: memoryObs("m1", T0),
		});
		expect(memoryRows(db)).toBe(1);
		const ackIdx = posted.findIndex(
			(m) => m.kind === "ack" && m.eventId === "m1",
		);
		const errIdx = posted.findIndex(
			(m) => m.kind === "error" && m.scope === "memory",
		);
		expect(ackIdx).toBeGreaterThanOrEqual(0);
		expect(errIdx).toBeGreaterThan(ackIdx);
		expect(
			posted.some((m) => m.kind === "error" && m.scope === "producerEvent"),
		).toBe(false);
	});

	it("a replayed event (same eventId) calls apply with wrote: false", () => {
		const memory = stubMemory();
		const { posted, core } = memoryCore(memory);
		const obs = memoryObs("m1", T0);
		core.handleMessage({
			kind: "producerEvent",
			eventId: "m1",
			observation: obs,
		});
		core.handleMessage({
			kind: "producerEvent",
			eventId: "m1",
			observation: obs,
		});
		expect(memory.apply.mock.calls.map((c) => c[1])).toEqual([true, false]);
		expect(posted.filter((m) => m.kind === "ack")).toHaveLength(2);
	});

	it("a represented sample (ingest false) is acked and not inserted", () => {
		const memory = stubMemory({ ingest: vi.fn(() => false) });
		const { db, posted, core } = memoryCore(memory);
		core.handleMessage({
			kind: "producerEvent",
			eventId: "m1",
			observation: memoryObs("m1", T0),
		});
		expect(memoryRows(db)).toBe(0);
		expect(posted.some((m) => m.kind === "ack" && m.eventId === "m1")).toBe(
			true,
		);
		expect(memory.apply).toHaveBeenCalledWith(expect.anything(), false);
		expect(getMeta(db, "first_capture_at")).toBeNull();
	});

	it("answers memory queries with a correlated memoryResult", () => {
		const { posted, core } = memoryCore(stubMemory());
		const queries = [
			{ name: "memoryRuns" },
			{ name: "memorySeries", runId: "run-A", range: "run" },
			{ name: "memoryFindings", runId: "run-A" },
			{ name: "memoryTypical", runId: "run-A", hours: [0, 1] },
		] satisfies InsightsQuery[];
		queries.forEach((query, i) =>
			core.handleMessage({ kind: "query", requestId: `mq-${i}`, query }),
		);
		const results = posted.filter(
			(m): m is Extract<InsightsWorkerToMain, { kind: "memoryResult" }> =>
				m.kind === "memoryResult",
		);
		expect(results.map((r) => r.requestId)).toEqual([
			"mq-0",
			"mq-1",
			"mq-2",
			"mq-3",
		]);
		expect(results[0]?.result).toEqual([]);
		expect(results[2]?.result).toEqual([]);
		expect(results[3]?.result).toEqual([null, null]);
	});

	it("a failing memory query posts a correlated queryError", () => {
		const { db, posted, core } = memoryCore(stubMemory());
		db.close();
		core.handleMessage({
			kind: "query",
			requestId: "mq-x",
			query: { name: "memoryRuns" },
		});
		expect(
			posted.some((m) => m.kind === "queryError" && m.requestId === "mq-x"),
		).toBe(true);
	});

	it("runs hourly once per hour of now (first tick runs it)", () => {
		const memory = stubMemory();
		const { clock, core } = memoryCore(memory);
		core.tick();
		expect(memory.hourly).toHaveBeenCalledTimes(1);
		clock.now += HOUR - 1;
		core.tick();
		expect(memory.hourly).toHaveBeenCalledTimes(1);
		clock.now += 1;
		core.tick();
		expect(memory.hourly).toHaveBeenCalledTimes(2);
	});

	it("a throwing hourly posts a memory error and the tick still posts status", () => {
		const memory = stubMemory({
			hourly: vi.fn(() => {
				throw new Error("thin boom");
			}),
		});
		const { posted, core } = memoryCore(memory);
		core.tick();
		expect(posted.some((m) => m.kind === "error" && m.scope === "memory")).toBe(
			true,
		);
		expect(posted.some((m) => m.kind === "status")).toBe(true);
	});

	it("prunes findings with the retention cutoff on the daily prune", () => {
		const { db, core } = memoryCore(stubMemory());
		const dayStart = Date.parse("2026-11-30T00:00:00.000Z");
		const cutoff = dayStart - 365 * 86_400_000;
		const finding = (id: string, lastSeen: number) =>
			upsertFinding(db, {
				findingId: id,
				appRunId: "run-old",
				rule: "orphan-terminal",
				process: "main",
				subject: id,
				severity: "critical",
				state: "resolved",
				firstSeen: lastSeen,
				lastSeen,
				acknowledgedAt: null,
				evidence: {},
			});
		finding("expired", cutoff - 1);
		finding("kept", cutoff);
		core.tick();
		expect(listFindings(db, "run-old").map((f) => f.findingId)).toEqual([
			"kept",
		]);
	});

	it("forwards memoryAck, memoryMonitor and memorySeedFindingForTest", () => {
		const memory = stubMemory();
		const { core } = memoryCore(memory);
		const detail = { source: "sampler", message: "slow tick", ms: 25 } as const;
		core.handleMessage({ kind: "memoryAck", findingId: "f1" });
		core.handleMessage({ kind: "memoryMonitor", detail });
		core.handleMessage({ kind: "memorySeedFindingForTest" });
		expect(memory.ack).toHaveBeenCalledWith("f1");
		expect(memory.monitor).toHaveBeenCalledWith(detail);
		expect(memory.seedFindingForTest).toHaveBeenCalledTimes(1);
	});

	it("logs one monitor line for a sampler error and one for repeated apply throws", () => {
		const logs = mkdtempSync(join(tmpdir(), "core-memory-"));
		try {
			const db = new Database(":memory:");
			migrate(db);
			const real = createMemoryMonitor({
				db,
				logsDir: logs,
				now: () => T0,
				runFootprint: async () => ({ ok: true, results: [] }),
				post: () => {},
			});
			const memory = {
				...real,
				apply: () => {
					throw new Error("apply boom");
				},
			};
			const core = createInsightsWorkerCore({
				db,
				reader: stubReader(),
				now: () => T0,
				post: () => {},
				memory,
			});
			core.handleMessage({
				kind: "memoryMonitor",
				detail: { source: "sampler", message: "sampler boom" },
			});
			for (const id of ["m1", "m2"]) {
				core.handleMessage({
					kind: "producerEvent",
					eventId: id,
					observation: memoryObs(id, T0),
				});
			}
			const lines = readFileSync(join(logs, "memory-warnings.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { event: string; detail: unknown });
			expect(lines.filter((l) => l.event === "monitor")).toEqual([
				expect.objectContaining({
					detail: { source: "sampler", message: "sampler boom" },
				}),
				expect.objectContaining({
					detail: { source: "worker", message: "apply boom" },
				}),
			]);
		} finally {
			rmSync(logs, { recursive: true, force: true });
		}
	});
});
