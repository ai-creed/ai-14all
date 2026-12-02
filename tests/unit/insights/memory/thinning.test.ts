import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
	AppMemoryAggPayload,
	type AppMemory,
	type AppMemoryAgg,
} from "../../../../services/insights/memory/memory-payloads.js";
import { memoryRewrites } from "../../../../services/insights/memory/memory-revision.js";
import {
	isRepresented,
	thinMemory,
} from "../../../../services/insights/memory/thinning.js";
import type { FootprintCarry } from "../../../../services/insights/memory/totals.js";
import { insertObservation } from "../../../../services/insights/store/observations.js";
import { migrate } from "../../../../services/insights/store/schema.js";
import { mirrorRecord, sampleFixture } from "./fixtures.js";

const BUCKET = 1_800_000;
const DAY = 86_400_000;
const B0 = 1_700_000_000_000 - (1_700_000_000_000 % BUCKET);
// Cutoff lands 10 min into bucket B0 + BUCKET: B0 is eligible, B0 + BUCKET straddles.
const NOW = B0 + BUCKET + DAY + 600_000;
const RUN = "run-1";
const noCarry = (): FootprintCarry => new Map();

function db(): Database.Database {
	const d = new Database(":memory:");
	migrate(d);
	return d;
}

function insertRaw(d: Database.Database, ts: number, sample: AppMemory): void {
	insertObservation(d, {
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
		payload: sample,
	});
}

function rawCount(d: Database.Database): number {
	return (
		d
			.prepare(
				"SELECT COUNT(*) AS n FROM observations WHERE kind = 'app.memory'",
			)
			.get() as { n: number }
	).n;
}

function aggRows(
	d: Database.Database,
): { event_id: string; payload: string }[] {
	return d
		.prepare(
			"SELECT event_id, payload FROM observations WHERE kind = 'app.memory.agg' ORDER BY event_ts",
		)
		.all() as { event_id: string; payload: string }[];
}

function onlyAgg(d: Database.Database): AppMemoryAgg {
	const rows = aggRows(d);
	expect(rows).toHaveLength(1);
	return AppMemoryAggPayload.parse(JSON.parse(rows[0].payload));
}

function mainOnly(over: Partial<AppMemory> = {}): AppMemory {
	return sampleFixture({
		mainWindow: null,
		rendererStale: true,
		...over,
	});
}

function withMainBytes(privateBytes: number): AppMemory {
	const base = sampleFixture();
	return sampleFixture({ main: { ...base.main, privateBytes } });
}

describe("thinMemory", () => {
	it("computes per-terminal estimates per sample across a resize", () => {
		const d = db();
		insertRaw(
			d,
			B0 + 30_000,
			mainOnly({ mainMirrors: [mirrorRecord({ rowsHeld: 10_000, cols: 80 })] }),
		);
		insertRaw(
			d,
			B0 + 60_000,
			mainOnly({ mainMirrors: [mirrorRecord({ rowsHeld: 4_000, cols: 200 })] }),
		);

		const result = thinMemory(d, NOW, noCarry);

		expect(result).toEqual({
			created: 1,
			merged: 0,
			droppedRepresented: 0,
			failed: 0,
		});
		const agg = onlyAgg(d);
		const term = agg.terminals.find((t) => t.side === "main");
		expect(term).toMatchObject({
			sessionId: "term-1",
			estFirst: 9_600_000,
			estFirstTs: B0 + 30_000,
			estLast: 9_600_000,
			estLastTs: B0 + 60_000,
			estMin: 9_600_000,
			estMean: 9_600_000,
			estMax: 9_600_000,
			rowsMax: 10_000,
			colsLast: 200,
			samples: 2,
		});
		expect(JSON.stringify(agg)).not.toContain("24000000");
		expect(rawCount(d)).toBe(0);
	});

	it("leaves a straddling bucket untouched and is idempotent on rerun", () => {
		const d = db();
		insertRaw(d, B0 + 30_000, sampleFixture());
		insertRaw(d, B0 + BUCKET + 30_000, sampleFixture());

		expect(thinMemory(d, NOW, noCarry).created).toBe(1);
		expect(rawCount(d)).toBe(1);
		const first = aggRows(d);
		expect(first[0].event_id).toBe(`memagg_${RUN}_${B0}`);

		expect(thinMemory(d, NOW, noCarry)).toEqual({
			created: 0,
			merged: 0,
			droppedRepresented: 0,
			failed: 0,
		});
		expect(aggRows(d)).toEqual(first);
		expect(rawCount(d)).toBe(1);
	});

	it("reduces bucket terminal totals from per-sample sums under partial presence", () => {
		const d = db();
		insertRaw(
			d,
			B0 + 30_000,
			mainOnly({
				mainMirrors: [
					mirrorRecord({ sessionId: "term-1", rowsHeld: 100, cols: 80 }),
					mirrorRecord({ sessionId: "term-2", rowsHeld: 200, cols: 80 }),
				],
			}),
		);
		insertRaw(
			d,
			B0 + 60_000,
			mainOnly({
				mainMirrors: [
					mirrorRecord({ sessionId: "term-1", rowsHeld: 100, cols: 80 }),
				],
			}),
		);

		thinMemory(d, NOW, noCarry);

		const agg = onlyAgg(d);
		expect(agg.totals.terminalsEst.mean).toBe((288_000 + 96_000) / 2);
		expect(agg.totals.terminalsEst.min).toBe(96_000);
		expect(agg.totals.terminalsEst.max).toBe(288_000);
		const term2 = agg.terminals.find((t) => t.sessionId === "term-2");
		expect(term2?.samples).toBe(1);
	});

	it("merges a unique late sample into the existing aggregate", () => {
		const d = db();
		insertRaw(d, B0 + 30_000, withMainBytes(100_000_000));
		insertRaw(d, B0 + 60_000, withMainBytes(110_000_000));
		insertRaw(d, B0 + 120_000, withMainBytes(120_000_000));
		thinMemory(d, NOW, noCarry);

		insertRaw(d, B0 + 90_000, withMainBytes(500_000_000));
		const result = thinMemory(d, NOW, noCarry);

		expect(result).toEqual({
			created: 0,
			merged: 1,
			droppedRepresented: 0,
			failed: 0,
		});
		const agg = onlyAgg(d);
		expect(agg.samples).toBe(4);
		expect(agg.sampleTs).toEqual([
			B0 + 30_000,
			B0 + 60_000,
			B0 + 90_000,
			B0 + 120_000,
		]);
		expect(agg.series.main.max).toBe(500_000_000);
		expect(agg.series.main.mean).toBeCloseTo(207_500_000);
		expect(agg.series.main.count).toBe(4);
		expect(agg.series.main.last).toBe(120_000_000);
		expect(rawCount(d)).toBe(0);
		expect(isRepresented(d, RUN, B0 + 90_000)).toBe(true);
	});

	it("counts a rewrite of the run only when a late sample changes an aggregate", () => {
		const d = db();
		insertRaw(d, B0 + 30_000, withMainBytes(100_000_000));
		insertRaw(d, B0 + 90_000, withMainBytes(120_000_000));
		thinMemory(d, NOW, noCarry);
		expect(memoryRewrites(d, RUN)).toBe(0);

		insertRaw(d, B0 + 30_000, withMainBytes(100_000_000));
		thinMemory(d, NOW, noCarry);
		expect(memoryRewrites(d, RUN)).toBe(0);

		insertRaw(d, B0 + 60_000, withMainBytes(500_000_000));
		thinMemory(d, NOW, noCarry);
		expect(memoryRewrites(d, RUN)).toBe(1);
		expect(memoryRewrites(db(), RUN)).toBe(0);
	});

	it("drops a duplicate replay without changing the aggregate", () => {
		const d = db();
		insertRaw(d, B0 + 30_000, withMainBytes(100_000_000));
		insertRaw(d, B0 + 60_000, withMainBytes(110_000_000));
		insertRaw(d, B0 + 90_000, withMainBytes(120_000_000));
		thinMemory(d, NOW, noCarry);
		const before = aggRows(d)[0].payload;

		insertRaw(d, B0 + 60_000, withMainBytes(110_000_000));
		const result = thinMemory(d, NOW, noCarry);

		expect(result).toEqual({
			created: 0,
			merged: 0,
			droppedRepresented: 1,
			failed: 0,
		});
		expect(aggRows(d)[0].payload).toBe(before);
		expect(rawCount(d)).toBe(0);
	});

	it("leaves raw rows in place when the aggregate insert fails", () => {
		const d = db();
		insertRaw(d, B0 + 30_000, sampleFixture());
		insertRaw(d, B0 + 60_000, sampleFixture());
		d.exec(`CREATE TRIGGER fail_agg BEFORE INSERT ON observations
			WHEN NEW.kind = 'app.memory.agg'
			BEGIN SELECT RAISE(ABORT, 'forced'); END`);

		expect(thinMemory(d, NOW, noCarry)).toEqual({
			created: 0,
			merged: 0,
			droppedRepresented: 0,
			failed: 1,
		});
		expect(rawCount(d)).toBe(2);
		expect(aggRows(d)).toHaveLength(0);
	});

	it("keeps an unparsable bucket's raw rows and thins later buckets", () => {
		const d = db();
		const B_PREV = B0 - BUCKET;
		insertRaw(d, B_PREV + 30_000, sampleFixture());
		insertRaw(d, B_PREV + 60_000, sampleFixture());
		d.prepare(
			"UPDATE observations SET payload = '{not json' WHERE event_ts = ?",
		).run(B_PREV + 60_000);
		insertRaw(d, B0 + 30_000, sampleFixture());

		const result = thinMemory(d, NOW, noCarry);

		expect(result).toEqual({
			created: 1,
			merged: 0,
			droppedRepresented: 0,
			failed: 1,
		});
		expect(aggRows(d).map((r) => r.event_id)).toEqual([`memagg_${RUN}_${B0}`]);
		expect(rawCount(d)).toBe(2);
	});

	it("treats an aggregate insert that writes nothing as a failure", () => {
		const d = db();
		insertRaw(d, B0 + 30_000, sampleFixture());
		insertObservation(d, {
			eventId: `memagg_${RUN}_${B0}`,
			kind: "app.memory.footprint",
			source: "app",
			origin: "app-managed",
			tsPrecision: "exact",
			eventTs: B0,
			parserVersion: 1,
			schemaVersion: 1,
			ingestedAt: 0,
			subjectId: null,
			appRunId: RUN,
			payload: { v: 1, results: [], failed: false },
		});

		const result = thinMemory(d, NOW, noCarry);

		expect(result.failed).toBe(1);
		expect(result.created).toBe(0);
		expect(rawCount(d)).toBe(1);
		expect(aggRows(d)).toHaveLength(0);
	});
});

describe("isRepresented", () => {
	it("is true only for timestamps in the bucket aggregate's sampleTs", () => {
		const d = db();
		insertRaw(d, B0 + 30_000, sampleFixture());
		expect(isRepresented(d, RUN, B0 + 30_000)).toBe(false);
		thinMemory(d, NOW, noCarry);
		expect(isRepresented(d, RUN, B0 + 30_000)).toBe(true);
		expect(isRepresented(d, RUN, B0 + 60_000)).toBe(false);
		expect(isRepresented(d, "other-run", B0 + 30_000)).toBe(false);
	});
});
