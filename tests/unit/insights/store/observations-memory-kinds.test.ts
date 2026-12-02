import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MEMORY_KINDS } from "../../../../services/insights/memory/memory-payloads.js";
import {
	insertObservation,
	type ObservationInput,
} from "../../../../services/insights/store/observations.js";
import { PAYLOAD_SCHEMAS } from "../../../../services/insights/store/payload-schemas.js";
import { migrate } from "../../../../services/insights/store/schema.js";
import { sampleFixture } from "../memory/fixtures.js";

function db(): Database.Database {
	const d = new Database(":memory:");
	migrate(d);
	return d;
}

function memObs(payload: Record<string, unknown>): ObservationInput {
	return {
		eventId: "m1",
		kind: "app.memory",
		source: "app-memory-collector",
		subjectId: "app",
		eventTs: 2000,
		tsPrecision: "exact",
		occurredStart: 2000,
		occurredEnd: 2000,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 5000,
		origin: "n/a",
		appRunId: "run-abc",
		payload,
	};
}

describe("memory observation kinds", () => {
	it("registers every MEMORY_KINDS kind", () => {
		for (const k of MEMORY_KINDS) expect(PAYLOAD_SCHEMAS[k]).toBeDefined();
	});

	it("writes a valid app.memory sample", () => {
		const d = db();
		insertObservation(d, memObs(sampleFixture()));
		expect(d.prepare("SELECT COUNT(*) c FROM observations").get()).toEqual({
			c: 1,
		});
	});

	it("rejects a sample carrying an absolute path as sessionId", () => {
		const d = db();
		const bad = sampleFixture({
			mainMirrors: [
				{
					sessionId: "/Users/x",
					rowsHeld: 1,
					cols: 1,
					altScreen: false,
					live: true,
					adopted: false,
				},
			],
		});
		expect(() => insertObservation(d, memObs(bad))).toThrow(
			/absolute-path-like/,
		);
	});
});
