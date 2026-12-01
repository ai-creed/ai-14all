import { describe, expect, it } from "vitest";
import {
	AppMemoryPayload,
	AppMemoryWindowPayload,
	MEMORY_KINDS,
} from "../../../../services/insights/memory/memory-payloads.js";
import { rendererPartFixture, sampleFixture } from "./fixtures.js";

describe("memory payloads", () => {
	it("accepts a full app.memory sample", () => {
		expect(() => AppMemoryPayload.parse(sampleFixture())).not.toThrow();
	});

	it("rejects a label or command field on a renderer entry", () => {
		const part = rendererPartFixture();
		for (const extra of [{ label: "x" }, { command: "ls" }]) {
			const bad = sampleFixture({
				mainWindow: {
					...part,
					entries: [{ ...part.entries![0]!, ...extra }],
				},
			});
			expect(() => AppMemoryPayload.parse(bad)).toThrow();
		}
	});

	it("rejects a non-integer byte value", () => {
		const bad = sampleFixture();
		bad.main.heapUsed = 1.5;
		expect(() => AppMemoryPayload.parse(bad)).toThrow();
	});

	it("lists the seven kinds", () => {
		expect(MEMORY_KINDS).toHaveLength(7);
	});

	it("accepts a window with a negative notAttributedMin", () => {
		const w = {
			v: 1,
			windowIndex: 0,
			awakeStart: 0,
			awakeEnd: 600_000,
			tsStart: 1,
			tsEnd: 600_001,
			sampleTs: [1],
			lastSampleTs: 1,
			samples: 1,
			sampledMs: 30_000,
			partial: false,
			main: { heapUsedMin: 1, terminalsEstLast: 1 },
			renderer: null,
			notAttributedMin: -5_000_000,
			ruleTotalMean: 1.5,
		};
		expect(() => AppMemoryWindowPayload.parse(w)).not.toThrow();
	});
});
