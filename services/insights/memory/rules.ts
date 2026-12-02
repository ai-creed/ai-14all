import type { AppMemory, AppMemoryWindow } from "./memory-payloads.js";
import { MEMORY_RULES } from "./memory-rules.js";
import type { SampleTotals } from "./totals.js";
import { fitTrend, trendInputs } from "./trend-windows.js";

export type MemoryRule =
	| "orphan-terminal"
	| "count-mismatch"
	| "heap-trend"
	| "unattributed-growth"
	| "above-typical"
	| "absolute-ceiling";

export type RuleKey = {
	rule: MemoryRule;
	process: "main" | "renderer" | null;
	subject: string | null;
};

export interface Hit {
	key: RuleKey;
	severity: "critical" | "warning" | "notice";
	evidence: Record<string, unknown>;
}

const BYTES_PER_MB = 1024 * 1024;
const MS_PER_HOUR = 3_600_000;

function sorted(ids: Iterable<string>): string[] {
	return [...new Set(ids)].sort();
}

function difference(a: Iterable<string>, b: ReadonlySet<string>): string[] {
	return sorted([...a].filter((id) => !b.has(id)));
}

function rendererEntries(sample: AppMemory) {
	if (sample.rendererStale) return null;
	return sample.mainWindow?.entries ?? null;
}

function rendererRegistry(sample: AppMemory) {
	const entries = rendererEntries(sample);
	const expected = sample.mainWindow?.expected;
	if (!entries || !expected) return null;
	return { entries, expected };
}

/**
 * True when this sample carries no renderer evidence for a renderer-side key,
 * so its condition is unknown rather than false (§5: stale renderer checks are
 * skipped). Main-side and process-less keys are always evaluated.
 */
export function rendererCheckSkipped(sample: AppMemory, key: RuleKey): boolean {
	if (key.process !== "renderer") return false;
	switch (key.rule) {
		case "orphan-terminal":
			return rendererEntries(sample) === null;
		case "count-mismatch":
			return rendererRegistry(sample) === null;
		case "heap-trend":
			return sample.rendererStale;
		default:
			return false;
	}
}

export function orphanHits(sample: AppMemory): Hit[] {
	const hits: Hit[] = [];
	const hit = (side: "main" | "renderer", sessionId: string): Hit => ({
		key: { rule: "orphan-terminal", process: side, subject: sessionId },
		severity: "critical",
		evidence: { sessionId, side },
	});
	const entries = rendererEntries(sample);
	if (entries) {
		const ids = entries.filter((e) => e.removed).map((e) => e.sessionId);
		for (const id of sorted(ids)) hits.push(hit("renderer", id));
	}
	const mainIds = sample.mainMirrors
		.filter((m) => !m.live && !m.adopted)
		.map((m) => m.sessionId);
	for (const id of sorted(mainIds)) hits.push(hit("main", id));
	return hits;
}

function mismatchHit(
	side: "main" | "renderer",
	actual: string[],
	expected: string[],
	openOrphanSubjects: ReadonlySet<string>,
	duplicates: string[],
): Hit | null {
	const actualSet = new Set(actual);
	const expectedSet = new Set(expected);
	const missing = difference(expectedSet, actualSet);
	const extra = difference(actualSet, expectedSet);
	const unexplained = extra.filter((id) => !openOrphanSubjects.has(id));
	if (missing.length === 0 && unexplained.length === 0 && !duplicates.length) {
		return null;
	}
	return {
		key: { rule: "count-mismatch", process: side, subject: side },
		severity: "warning",
		evidence: {
			side,
			missing,
			extra,
			...(duplicates.length > 0 ? { duplicates: sorted(duplicates) } : {}),
		},
	};
}

export function countMismatchHits(
	sample: AppMemory,
	openOrphanSubjects: ReadonlySet<string>,
): Hit[] {
	const hits: Hit[] = [];
	const registry = rendererRegistry(sample);
	if (registry) {
		const hit = mismatchHit(
			"renderer",
			registry.entries.map((e) => e.sessionId),
			registry.expected.map((e) => e.terminalSessionId),
			openOrphanSubjects,
			[],
		);
		if (hit) hits.push(hit);
	}
	const main = mismatchHit(
		"main",
		sample.mainMirrors.map((m) => m.sessionId),
		sample.expectedMainSessionIds,
		openOrphanSubjects,
		sample.duplicateMirrorIds,
	);
	if (main) hits.push(main);
	return hits;
}

interface FittedTrend {
	slopeMBPerH: number;
	r2: number;
	points: Array<{ xHours: number; yMB: number }>;
	used: AppMemoryWindow[];
}

function fitSeries(
	windows: AppMemoryWindow[],
	nowAwakeMs: number,
	series: "mainHeap" | "rendererHeap" | "notAttributed",
): FittedTrend | null {
	const points = trendInputs(windows, nowAwakeMs, series);
	const fit = fitTrend(points);
	if (!fit || fit.n < MEMORY_RULES.minTrendWindows) return null;
	if (fit.r2 < MEMORY_RULES.heapTrendR2) return null;
	const horizonStart = nowAwakeMs - MEMORY_RULES.trendHorizonAwakeMs;
	const used = windows
		.filter(
			(w) =>
				w.awakeEnd > horizonStart &&
				(series !== "rendererHeap" || w.renderer !== null),
		)
		.sort((a, b) => a.awakeStart - b.awakeStart);
	return { slopeMBPerH: fit.slopeMBPerH, r2: fit.r2, points, used };
}

function trendEvidence(
	fit: FittedTrend,
	terminalEstGrowthMB: number | null,
): Record<string, unknown> {
	const first = fit.used[0]!;
	const last = fit.used[fit.used.length - 1]!;
	return {
		windowH: MEMORY_RULES.trendHorizonAwakeMs / MS_PER_HOUR,
		slopeMBPerH: fit.slopeMBPerH,
		r2: fit.r2,
		heapMinFirstMB: fit.points[0]!.yMB,
		heapMinLastMB: fit.points[fit.points.length - 1]!.yMB,
		...(terminalEstGrowthMB === null ? {} : { terminalEstGrowthMB }),
		sampleRange: [first.tsStart, last.tsEnd],
	};
}

export function heapTrendHit(
	windows: AppMemoryWindow[],
	nowAwakeMs: number,
	process: "main" | "renderer",
): Hit | null {
	const fit = fitSeries(
		windows,
		nowAwakeMs,
		process === "main" ? "mainHeap" : "rendererHeap",
	);
	if (!fit || fit.slopeMBPerH <= MEMORY_RULES.heapTrendSlopeMBPerH) return null;
	const spanHours =
		fit.points[fit.points.length - 1]!.xHours - fit.points[0]!.xHours;
	const heapGrowthMB = fit.slopeMBPerH * spanHours;
	const terminalsLast = (w: AppMemoryWindow) =>
		(process === "main" ? w.main : w.renderer)?.terminalsEstLast ?? 0;
	const terminalGrowthMB =
		(terminalsLast(fit.used[fit.used.length - 1]!) -
			terminalsLast(fit.used[0]!)) /
		BYTES_PER_MB;
	if (terminalGrowthMB >= MEMORY_RULES.terminalGrowthShare * heapGrowthMB) {
		return null;
	}
	return {
		key: { rule: "heap-trend", process, subject: null },
		severity: "warning",
		evidence: trendEvidence(fit, terminalGrowthMB),
	};
}

export function unattributedGrowthHit(
	windows: AppMemoryWindow[],
	nowAwakeMs: number,
): Hit | null {
	const fit = fitSeries(windows, nowAwakeMs, "notAttributed");
	if (!fit || fit.slopeMBPerH <= MEMORY_RULES.unattributedSlopeMBPerH) {
		return null;
	}
	return {
		key: { rule: "unattributed-growth", process: null, subject: null },
		severity: "warning",
		evidence: trendEvidence(fit, null),
	};
}

export function aboveTypicalHit(
	totals: SampleTotals,
	typical: { p25: number; p75: number; runs: number } | null,
): Hit | null {
	if (!typical) return null;
	if (totals.ruleTotal <= typical.p75 * MEMORY_RULES.typicalFactor) return null;
	return {
		key: { rule: "above-typical", process: null, subject: null },
		severity: "notice",
		evidence: {
			ruleTotal: totals.ruleTotal,
			p75: typical.p75,
			p25: typical.p25,
			runs: typical.runs,
			factor: totals.ruleTotal / typical.p75,
		},
	};
}

export function absoluteCeilingHit(totals: SampleTotals): Hit | null {
	if (totals.ruleTotal < MEMORY_RULES.ceilingBytes) return null;
	return {
		key: { rule: "absolute-ceiling", process: null, subject: null },
		severity: "warning",
		evidence: {
			ruleTotal: totals.ruleTotal,
			ceilingBytes: MEMORY_RULES.ceilingBytes,
		},
	};
}
