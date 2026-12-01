import { MEMORY_RULES } from "./memory-rules.js";

export type RunEvent = {
	kind: "sample" | "suspend" | "resume" | "run-end";
	ts: number;
};

export function createRunTracker(_appRunId: string): {
	push(e: RunEvent): { gap: boolean; awakeMs: number };
	awakeAt(ts: number): number;
	suspendedIntervals(): Array<[number, number]>;
	firstTs(): number | null;
	lastSampleTs(): number | null;
	ended(): boolean;
} {
	let first: number | null = null;
	let lastSample: number | null = null;
	let ended = false;
	let afterSuspend = false;
	let openSuspendStart: number | null = null;
	const closed: Array<[number, number]> = [];

	const intervals = (): Array<[number, number]> => closed.map((i) => [...i]);

	function awakeAt(ts: number): number {
		if (first === null) return 0;
		let suspended = 0;
		const all: Array<[number, number]> = [...closed];
		if (openSuspendStart !== null) all.push([openSuspendStart, ts]);
		for (const [s, e] of all) {
			const overlap = Math.min(e, ts) - Math.max(s, first);
			if (overlap > 0) suspended += overlap;
		}
		return Math.max(0, ts - first - suspended);
	}

	function closeOpenSuspend(ts: number): void {
		if (openSuspendStart === null) return;
		closed.push([openSuspendStart, Math.max(ts, openSuspendStart)]);
		openSuspendStart = null;
	}

	return {
		push(e) {
			if (e.kind === "sample" && lastSample !== null && e.ts <= lastSample) {
				return { gap: false, awakeMs: awakeAt(e.ts) };
			}
			if (first === null) first = e.ts;
			let gap = false;
			if (e.kind === "suspend") {
				if (openSuspendStart === null) openSuspendStart = e.ts;
				afterSuspend = true;
			} else if (e.kind === "resume") {
				closeOpenSuspend(e.ts);
				afterSuspend = true;
			} else if (e.kind === "run-end") {
				closeOpenSuspend(e.ts);
				ended = true;
			} else {
				closeOpenSuspend(e.ts);
				gap =
					afterSuspend ||
					(lastSample !== null && e.ts - lastSample > MEMORY_RULES.gapMs);
				afterSuspend = false;
				lastSample = e.ts;
			}
			return { gap, awakeMs: awakeAt(e.ts) };
		},
		awakeAt,
		suspendedIntervals: intervals,
		firstTs: () => first,
		lastSampleTs: () => lastSample,
		ended: () => ended,
	};
}

export function runEndsFor(
	runs: Array<{ appRunId: string; firstTs: number; hasRunEnd: boolean }>,
): Map<string, "quit" | "crashed" | "open"> {
	const out = new Map<string, "quit" | "crashed" | "open">();
	for (const run of runs) {
		if (run.hasRunEnd) {
			out.set(run.appRunId, "quit");
			continue;
		}
		const superseded = runs.some((r) => r.firstTs > run.firstTs);
		out.set(run.appRunId, superseded ? "crashed" : "open");
	}
	return out;
}
