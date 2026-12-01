import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { upsertFinding } from "../../../../services/insights/memory/findings-store.js";
import { createMemoryMonitor } from "../../../../services/insights/memory/memory-monitor.js";
import { memoryFindings } from "../../../../services/insights/memory/memory-queries.js";
import type { Finding } from "../../../../services/insights/memory/rule-engine.js";
import { migrate } from "../../../../services/insights/store/schema.js";
import type { ObservationInput } from "../../../../services/insights/store/observations.js";
import { sampleFixture } from "./fixtures.js";

const T0 = 1_700_000_000_000;
const RUN = "R";
const WRITE_SQL = /\b(INSERT|UPDATE|DELETE)\b/i;

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	vi.restoreAllMocks();
});

function setup(readOnly: boolean) {
	const db = new Database(":memory:");
	migrate(db);
	const logsDir = mkdtempSync(join(tmpdir(), "mem-ro-"));
	dirs.push(logsDir);
	const post = vi.fn();
	const monitor = createMemoryMonitor({
		db,
		logsDir,
		now: () => T0,
		runFootprint: async () => ({ ok: true, results: [] }),
		post,
		readOnly,
	});
	return { db, post, monitor };
}

function finding(): Finding {
	return {
		findingId: "f1",
		appRunId: RUN,
		rule: "orphan-terminal",
		process: "main",
		subject: "s1",
		severity: "critical",
		state: "open",
		firstSeen: T0,
		lastSeen: T0,
		acknowledgedAt: null,
		evidence: { sessionId: "s1", side: "main" },
	};
}

function sampleObs(): ObservationInput {
	return {
		eventId: `mem_${RUN}_${T0}`,
		kind: "app.memory",
		source: "app",
		origin: "app-managed",
		tsPrecision: "exact",
		eventTs: T0,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 0,
		subjectId: null,
		appRunId: RUN,
		payload: sampleFixture(),
	};
}

describe("read-only memory monitor", () => {
	it("still answers findings queries over a populated DB", () => {
		const { db, monitor } = setup(true);
		upsertFinding(db, finding());
		monitor.boot();
		expect(memoryFindings(db, RUN).map((f) => f.findingId)).toEqual(["f1"]);
	});

	it("performs no writes through boot, apply, hourly, ack or seed", () => {
		const { db, post, monitor } = setup(true);
		upsertFinding(db, finding());
		const prepare = vi.spyOn(db, "prepare");
		const exec = vi.spyOn(db, "exec");
		monitor.boot();
		const obs = sampleObs();
		expect(monitor.ingest(obs)).toBe(false);
		monitor.apply(obs, true);
		monitor.hourly();
		monitor.ack("f1");
		monitor.seedFindingForTest();
		const sql = [...prepare.mock.calls, ...exec.mock.calls].map(
			(c) => c[0] as string,
		);
		expect(sql.filter((s) => WRITE_SQL.test(s))).toEqual([]);
		expect(sql).toEqual([]);
		expect(post).not.toHaveBeenCalled();
		expect(memoryFindings(db, RUN)[0]!.acknowledgedAt).toBeNull();
	});
});

describe("memory monitor boot recovery", () => {
	it("re-runs boot on the next apply after boot threw", () => {
		const { db, monitor } = setup(false);
		const prepare = vi.spyOn(db, "prepare");
		prepare.mockImplementationOnce(() => {
			throw new Error("db busy");
		});
		expect(() => monitor.boot()).toThrow("db busy");
		prepare.mockClear();
		monitor.apply(sampleObs(), false);
		const sql = prepare.mock.calls.map((c) => c[0] as string);
		expect(sql.some((s) => s.includes("GROUP BY app_run_id"))).toBe(true);
	});
});
