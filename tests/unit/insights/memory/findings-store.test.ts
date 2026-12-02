import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import {
	ackFinding,
	listFindings,
	loadOpenFindings,
	pruneFindings,
	upsertFinding,
} from "../../../../services/insights/memory/findings-store.js";
import type { Finding } from "../../../../services/insights/memory/rule-engine.js";
import { migrate } from "../../../../services/insights/store/schema.js";

function finding(over: Partial<Finding> = {}): Finding {
	return {
		findingId: "mw_1201T1540_heap-trend_9c1e",
		appRunId: "run-1",
		rule: "heap-trend",
		process: "renderer",
		subject: null,
		severity: "warning",
		state: "open",
		firstSeen: 1000,
		lastSeen: 2000,
		acknowledgedAt: null,
		evidence: { slopeMBPerH: 4.1, sampleRange: [1, 2] },
		...over,
	};
}

describe("findings-store", () => {
	let db: Database.Database;
	beforeEach(() => {
		db = new Database(":memory:");
		migrate(db);
	});

	it("round-trips an upserted finding", () => {
		const f = finding({ subject: "term-1", process: null });
		upsertFinding(db, f);
		expect(loadOpenFindings(db, "run-1")).toEqual([f]);
	});

	it("upsert replaces an existing finding by id", () => {
		upsertFinding(db, finding());
		upsertFinding(db, finding({ state: "resolved", lastSeen: 3000 }));
		expect(loadOpenFindings(db, "run-1")).toEqual([]);
		expect(listFindings(db, "run-1")).toHaveLength(1);
		expect(listFindings(db, "run-1")[0]?.lastSeen).toBe(3000);
	});

	it("loadOpenFindings is scoped to the run and open state", () => {
		upsertFinding(db, finding());
		upsertFinding(db, finding({ findingId: "b", state: "resolved" }));
		upsertFinding(db, finding({ findingId: "c", appRunId: "run-2" }));
		expect(loadOpenFindings(db, "run-1").map((f) => f.findingId)).toEqual([
			"mw_1201T1540_heap-trend_9c1e",
		]);
	});

	it("listFindings returns newest first", () => {
		upsertFinding(db, finding({ findingId: "old", firstSeen: 100 }));
		upsertFinding(db, finding({ findingId: "new", firstSeen: 900 }));
		expect(listFindings(db, "run-1").map((f) => f.findingId)).toEqual([
			"new",
			"old",
		]);
	});

	it("ackFinding sets acknowledged_at once and returns the finding", () => {
		upsertFinding(db, finding());
		const first = ackFinding(db, "mw_1201T1540_heap-trend_9c1e", 5000);
		expect(first?.acknowledgedAt).toBe(5000);
		const second = ackFinding(db, "mw_1201T1540_heap-trend_9c1e", 9000);
		expect(second?.acknowledgedAt).toBe(5000);
	});

	it("ackFinding returns null for an unknown id", () => {
		expect(ackFinding(db, "nope", 1)).toBeNull();
	});

	it("pruneFindings removes only rows with last_seen before the cutoff", () => {
		upsertFinding(db, finding({ findingId: "old", lastSeen: 100 }));
		upsertFinding(db, finding({ findingId: "edge", lastSeen: 500 }));
		upsertFinding(db, finding({ findingId: "new", lastSeen: 900 }));
		pruneFindings(db, 500);
		expect(
			listFindings(db, "run-1")
				.map((f) => f.findingId)
				.sort(),
		).toEqual(["edge", "new"]);
	});
});
