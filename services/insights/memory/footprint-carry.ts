import type { AppMemoryFootprint, ProcessMetric } from "./memory-payloads.js";
import type { FootprintCarry } from "./totals.js";

/** A successful `app.memory.footprint` observation: its timestamp and results. */
export interface FootprintProbe {
	ts: number;
	results: AppMemoryFootprint["results"];
}

/**
 * A probe is stamped at the timestamp of the sample that triggered it and
 * finishes after that sample was evaluated, so it applies only to later
 * samples. Live resolution, history queries and thinning all use this rule.
 */
export function probeApplies(probeTs: number, sampleTs: number): boolean {
	return probeTs < sampleTs;
}

/**
 * The footprint values a sample receives from its run's latest successful
 * probe before it. A result carries only to the process it measured: same
 * pid and same creation time. A result without a recorded creation time
 * cannot prove that and is not carried.
 */
export function footprintCarry(
	probe: FootprintProbe | null,
	sampleTs: number,
	processes: readonly ProcessMetric[],
): FootprintCarry {
	const carry: FootprintCarry = new Map();
	if (!probe || !probeApplies(probe.ts, sampleTs)) return carry;
	for (const r of probe.results) {
		if (r.creationTime === undefined) continue;
		const live = processes.find((p) => p.pid === r.pid);
		if (!live || live.creationTime !== r.creationTime) continue;
		carry.set(r.pid, { bytes: r.footprintBytes, measuredAt: probe.ts });
	}
	return carry;
}
