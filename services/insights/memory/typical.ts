import type { AppMemoryWindow } from "./memory-payloads.js";
import { MEMORY_RULES } from "./memory-rules.js";

export interface RunWindows {
	appRunId: string;
	firstTs: number;
	end: "quit" | "crashed" | "open";
	awakeUptimeMs: number;
	/** Only the window fields the baseline reads. */
	windows: Pick<
		AppMemoryWindow,
		"awakeStart" | "sampledMs" | "ruleTotalMean"
	>[];
}

export function eligibleBaselineRuns(
	runs: RunWindows[],
	currentRunId: string,
): RunWindows[] {
	return runs
		.filter((run) => {
			if (run.appRunId === currentRunId || run.end === "open") return false;
			if (run.awakeUptimeMs <= 0) return false;
			const sampled = run.windows.reduce((n, w) => n + w.sampledMs, 0);
			const gapShare = 1 - sampled / run.awakeUptimeMs;
			return gapShare <= MEMORY_RULES.typicalMaxGapShare + 1e-9;
		})
		.sort((a, b) => b.firstTs - a.firstTs)
		.slice(0, MEMORY_RULES.typicalRuns);
}

function percentile(sorted: number[], p: number): number {
	const rank = (sorted.length - 1) * p;
	const lo = Math.floor(rank);
	const hi = Math.ceil(rank);
	return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
}

export function typicalAt(
	runs: RunWindows[],
	hour: number,
): { p25: number; p75: number; runs: number } | null {
	const bucket = MEMORY_RULES.typicalBucketAwakeMs;
	const means: number[] = [];
	for (const run of runs) {
		if (run.awakeUptimeMs < (hour + 1) * bucket) continue;
		const inHour = run.windows.filter(
			(w) =>
				w.awakeStart >= hour * bucket && w.awakeStart < (hour + 1) * bucket,
		);
		if (inHour.length === 0) continue;
		means.push(inHour.reduce((n, w) => n + w.ruleTotalMean, 0) / inHour.length);
	}
	if (means.length < MEMORY_RULES.typicalMinRuns) return null;
	means.sort((a, b) => a - b);
	return {
		p25: percentile(means, 1 - MEMORY_RULES.typicalPercentile),
		p75: percentile(means, MEMORY_RULES.typicalPercentile),
		runs: means.length,
	};
}
