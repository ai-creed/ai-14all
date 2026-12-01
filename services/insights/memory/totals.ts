import type { AppMemory, RendererPart } from "./memory-payloads.js";

export function estimateBytes(rows: number, cols: number): number {
	return rows * cols * 12;
}

export type FootprintCarry = Map<number, { bytes: number; measuredAt: number }>;

export interface SampleTotals {
	main: number;
	renderer: number | null;
	insightsWindow: number | null;
	gpu: { bytes: number; measured: boolean } | null;
	helpers: { bytes: number; measured: boolean };
	terminalsEst: number;
	terminalsEstBySide: { renderer: number; main: number };
	total: number;
	ruleTotal: number;
	notAttributed: number;
	mainHeap: number;
	rendererHeap: number | null;
}

function sumProcesses(
	pids: AppMemory["processes"],
	carry: FootprintCarry,
): { bytes: number; measuredBytes: number; measured: boolean } {
	let bytes = 0;
	let measuredBytes = 0;
	let measured = true;
	for (const p of pids) {
		const carried = carry.get(p.pid);
		if (carried) {
			bytes += carried.bytes;
			measuredBytes += carried.bytes;
		} else {
			bytes += p.workingSetBytes;
			measured = false;
		}
	}
	return { bytes, measuredBytes, measured };
}

function rendererEstimate(part: RendererPart | null): number {
	let sum = 0;
	for (const e of part?.entries ?? []) sum += estimateBytes(e.rowsHeld, e.cols);
	return sum;
}

export function resolveSampleTotals(
	sample: AppMemory,
	carry: FootprintCarry,
): SampleTotals {
	const mainWindow = sample.rendererStale ? null : sample.mainWindow;
	const insights = sample.insightsWindowStale ? null : sample.insightsWindow;
	const rendererPids = new Set<number>();
	for (const part of [sample.mainWindow, sample.insightsWindow]) {
		if (part) rendererPids.add(part.pid);
	}
	const others = sample.processes.filter(
		(p) => p.type !== "Browser" && p.type !== "Tab" && !rendererPids.has(p.pid),
	);
	const gpuProcs = others.filter((p) => p.type === "GPU");
	const gpuSum = gpuProcs.length > 0 ? sumProcesses(gpuProcs, carry) : null;
	const helperSum = sumProcesses(
		others.filter((p) => p.type !== "GPU"),
		carry,
	);

	const gpu = gpuSum && { bytes: gpuSum.bytes, measured: gpuSum.measured };
	const helpers = { bytes: helperSum.bytes, measured: helperSum.measured };

	const mainEst = sample.mainMirrors.reduce(
		(n, m) => n + estimateBytes(m.rowsHeld, m.cols),
		0,
	);
	const rendererEst = rendererEstimate(mainWindow);
	const terminalsEst = mainEst + rendererEst;

	const main = sample.main.privateBytes;
	const renderer = mainWindow ? mainWindow.privateBytes : null;
	const insightsWindow = insights ? insights.privateBytes : null;
	const base = main + (renderer ?? 0) + (insightsWindow ?? 0);

	return {
		main,
		renderer,
		insightsWindow,
		gpu,
		helpers,
		terminalsEst,
		terminalsEstBySide: { renderer: rendererEst, main: mainEst },
		total: base + (gpu?.bytes ?? 0) + helpers.bytes,
		ruleTotal: base + (gpuSum?.measuredBytes ?? 0) + helperSum.measuredBytes,
		notAttributed: main + (renderer ?? 0) - terminalsEst,
		mainHeap: sample.main.heapUsed,
		rendererHeap: mainWindow ? mainWindow.heapUsedBytes : null,
	};
}
