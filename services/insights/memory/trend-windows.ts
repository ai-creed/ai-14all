import type { AppMemoryWindow } from "./memory-payloads.js";
import { MEMORY_RULES } from "./memory-rules.js";
import type { SampleTotals } from "./totals.js";

const SAMPLE_MS = 30_000;
const MS_PER_HOUR = 3_600_000;
const BYTES_PER_MB = 1024 * 1024;

export interface WindowInput {
	ts: number;
	awakeMs: number;
	gap: boolean;
	totals: SampleTotals;
	rendererStale: boolean;
}

function rendererHeap(input: WindowInput): number | null {
	return input.rendererStale ? null : input.totals.rendererHeap;
}

function buildWindow(
	index: number,
	inputs: WindowInput[],
	partial: boolean,
): AppMemoryWindow {
	const sorted = [...inputs].sort((a, b) => a.ts - b.ts);
	const first = sorted[0]!;
	const last = sorted[sorted.length - 1]!;
	const awakeStart = Math.min(...sorted.map((i) => i.awakeMs));
	const rendererInputs = sorted.filter((i) => rendererHeap(i) !== null);
	const lastRenderer = rendererInputs[rendererInputs.length - 1];
	return {
		v: 1,
		windowIndex: index,
		awakeStart,
		awakeEnd: partial
			? Math.max(...sorted.map((i) => i.awakeMs))
			: awakeStart + MEMORY_RULES.windowAwakeMs,
		tsStart: first.ts,
		tsEnd: last.ts,
		sampleTs: sorted.map((i) => i.ts),
		lastSampleTs: last.ts,
		samples: sorted.length,
		sampledMs: sorted.length * SAMPLE_MS,
		partial,
		main: {
			heapUsedMin: Math.min(...sorted.map((i) => i.totals.mainHeap)),
			terminalsEstLast: last.totals.terminalsEstBySide.main,
		},
		renderer: lastRenderer
			? {
					heapUsedMin: Math.min(
						...rendererInputs.map((i) => rendererHeap(i) as number),
					),
					terminalsEstLast: lastRenderer.totals.terminalsEstBySide.renderer,
				}
			: null,
		notAttributedMin: Math.min(...sorted.map((i) => i.totals.notAttributed)),
		ruleTotalMean:
			sorted.reduce((n, i) => n + i.totals.ruleTotal, 0) / sorted.length,
	};
}

export function createWindowAccumulator(_appRunId: string, startIndex: number) {
	let index = startIndex;
	let inputs: WindowInput[] = [];

	function close(partial: boolean): AppMemoryWindow | null {
		if (inputs.length === 0) return null;
		const window = buildWindow(index, inputs, partial);
		index += 1;
		inputs = [];
		return window;
	}

	function inProgressSpan(): { start: number; end: number } | null {
		if (inputs.length === 0) return null;
		const stamps = inputs.map((i) => i.ts);
		return { start: Math.min(...stamps), end: Math.max(...stamps) };
	}

	return {
		add(input: WindowInput): AppMemoryWindow[] {
			const closed: AppMemoryWindow[] = [];
			if (input.gap) {
				const partial = close(true);
				if (partial) closed.push(partial);
			} else if (
				inputs.length > 0 &&
				input.awakeMs - Math.min(...inputs.map((i) => i.awakeMs)) >=
					MEMORY_RULES.windowAwakeMs
			) {
				const full = close(false);
				if (full) closed.push(full);
			}
			inputs.push(input);
			return closed;
		},
		closeOnSuspend(): AppMemoryWindow | null {
			return close(true);
		},
		reopen(samples: WindowInput[]): void {
			inputs = [...samples];
		},
		mergeLate(input: WindowInput): "in-progress" | "outside" {
			const span = inProgressSpan();
			if (!span || input.ts < span.start || input.ts > span.end) {
				return "outside";
			}
			if (!inputs.some((i) => i.ts === input.ts)) inputs.push(input);
			return "in-progress";
		},
		nextIndex(): number {
			return index;
		},
	};
}

export function mergeLateSample(
	window: AppMemoryWindow,
	input: WindowInput,
): AppMemoryWindow | null {
	if (window.sampleTs.includes(input.ts)) return null;
	const samples = window.samples + 1;
	const sampleTs = [...window.sampleTs, input.ts].sort((a, b) => a - b);
	const isNewest = input.ts > window.lastSampleTs;
	const lateRendererHeap = rendererHeap(input);

	let renderer = window.renderer;
	if (lateRendererHeap !== null) {
		renderer = {
			heapUsedMin: Math.min(
				renderer?.heapUsedMin ?? lateRendererHeap,
				lateRendererHeap,
			),
			terminalsEstLast:
				!renderer || isNewest
					? input.totals.terminalsEstBySide.renderer
					: renderer.terminalsEstLast,
		};
	}

	return {
		...window,
		tsStart: Math.min(window.tsStart, input.ts),
		tsEnd: Math.max(window.tsEnd, input.ts),
		sampleTs,
		lastSampleTs: isNewest ? input.ts : window.lastSampleTs,
		samples,
		sampledMs: samples * SAMPLE_MS,
		main: {
			heapUsedMin: Math.min(window.main.heapUsedMin, input.totals.mainHeap),
			terminalsEstLast: isNewest
				? input.totals.terminalsEstBySide.main
				: window.main.terminalsEstLast,
		},
		renderer,
		notAttributedMin: Math.min(
			window.notAttributedMin,
			input.totals.notAttributed,
		),
		ruleTotalMean:
			(window.ruleTotalMean * window.samples + input.totals.ruleTotal) /
			samples,
	};
}

export function lateSampleWindow(
	input: WindowInput,
	index: number,
): AppMemoryWindow {
	return buildWindow(index, [input], true);
}

/**
 * The windows already closed when the sample at `ts` was evaluated. A window
 * closes on the sample after its last one (or on suspend), so a window whose
 * last sample is `ts` itself was still in progress then.
 */
export function windowsClosedBefore(
	windows: AppMemoryWindow[],
	ts: number,
): AppMemoryWindow[] {
	return windows.filter((w) => w.tsEnd < ts);
}

export function fitTrend(
	points: Array<{ xHours: number; yMB: number }>,
): { slopeMBPerH: number; r2: number; n: number } | null {
	const n = points.length;
	if (n < 2) return null;
	const meanX = points.reduce((s, p) => s + p.xHours, 0) / n;
	const meanY = points.reduce((s, p) => s + p.yMB, 0) / n;
	let sxx = 0;
	let sxy = 0;
	let syy = 0;
	for (const p of points) {
		const dx = p.xHours - meanX;
		const dy = p.yMB - meanY;
		sxx += dx * dx;
		sxy += dx * dy;
		syy += dy * dy;
	}
	if (sxx === 0) return null;
	const slopeMBPerH = sxy / sxx;
	const r2 = syy === 0 ? 1 : (sxy * sxy) / (sxx * syy);
	return { slopeMBPerH, r2, n };
}

export function trendInputs(
	windows: AppMemoryWindow[],
	nowAwakeMs: number,
	series: "mainHeap" | "rendererHeap" | "notAttributed",
): Array<{ xHours: number; yMB: number }> {
	const horizonStart = nowAwakeMs - MEMORY_RULES.trendHorizonAwakeMs;
	const points: Array<{ xHours: number; yMB: number }> = [];
	for (const w of windows) {
		if (w.awakeEnd <= horizonStart) continue;
		const bytes =
			series === "mainHeap"
				? w.main.heapUsedMin
				: series === "rendererHeap"
					? (w.renderer?.heapUsedMin ?? null)
					: w.notAttributedMin;
		if (bytes === null) continue;
		points.push({
			xHours: (w.awakeStart + w.awakeEnd) / 2 / MS_PER_HOUR,
			yMB: bytes / BYTES_PER_MB,
		});
	}
	return points.sort((a, b) => a.xHours - b.xHours);
}
