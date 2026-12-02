import { describe, expect, it } from "vitest";
import {
	footprintCarry,
	probeApplies,
} from "../../../../services/insights/memory/footprint-carry.js";
import type { ProcessMetric } from "../../../../services/insights/memory/memory-payloads.js";

const gpu = (creationTime: number): ProcessMetric => ({
	pid: 300,
	type: "GPU",
	serviceName: null,
	creationTime,
	workingSetBytes: 50_000_000,
});

const probe = (ts: number, creationTime?: number) => ({
	ts,
	results: [
		{
			pid: 300,
			type: "GPU",
			footprintBytes: 1_000_000_000,
			...(creationTime === undefined ? {} : { creationTime }),
		},
	],
});

describe("probeApplies", () => {
	it("applies a probe only to samples strictly after it", () => {
		expect(probeApplies(100, 101)).toBe(true);
		expect(probeApplies(100, 100)).toBe(false);
		expect(probeApplies(100, 99)).toBe(false);
	});
});

describe("footprintCarry", () => {
	it("carries a result to the process the probe measured", () => {
		expect(footprintCarry(probe(100, 3_000), 200, [gpu(3_000)])).toEqual(
			new Map([[300, { bytes: 1_000_000_000, measuredAt: 100 }]]),
		);
	});

	it("drops a result when the pid now belongs to a different process", () => {
		expect(footprintCarry(probe(100, 3_000), 200, [gpu(9_999)]).size).toBe(0);
	});

	it("drops a result whose pid is not in the sample", () => {
		expect(footprintCarry(probe(100, 3_000), 200, []).size).toBe(0);
	});

	it("drops a result without a recorded creation time", () => {
		expect(footprintCarry(probe(100), 200, [gpu(3_000)]).size).toBe(0);
	});

	it("never applies a probe to the sample at its own timestamp", () => {
		expect(footprintCarry(probe(200, 3_000), 200, [gpu(3_000)]).size).toBe(0);
	});

	it("returns an empty carry without a probe", () => {
		expect(footprintCarry(null, 200, [gpu(3_000)]).size).toBe(0);
	});
});
