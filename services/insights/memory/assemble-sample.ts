import type {
	RendererMemoryReport,
	RendererProcessMetrics,
} from "../../../shared/models/memory-report.js";
import type { ObservationInput } from "../store/observations.js";
import type { collectMainMirrors } from "./main-mirrors.js";
import type {
	AppMemory,
	ProcessMetric,
	RendererPart,
} from "./memory-payloads.js";

export interface HeldRendererPart {
	receivedAt: number;
	metrics: RendererProcessMetrics;
	report: RendererMemoryReport;
}

export const RENDERER_STALE_MS = 90_000;

function toPart(held: HeldRendererPart): RendererPart {
	return {
		reportedAt: held.receivedAt,
		...held.metrics,
		entries: held.report.entries,
		expected: held.report.expected,
	};
}

function isStale(held: HeldRendererPart | null, ts: number): boolean {
	return !held || ts - held.receivedAt > RENDERER_STALE_MS;
}

export function assembleMemorySample(input: {
	ts: number;
	appRunId: string;
	processes: ProcessMetric[];
	main: AppMemory["main"];
	mirrors: ReturnType<typeof collectMainMirrors>;
	mainWindow: HeldRendererPart | null;
	insightsWindow: HeldRendererPart | null;
	insightsWindowOpen: boolean;
}): ObservationInput {
	const payload: AppMemory = {
		v: 1,
		processes: input.processes,
		main: input.main,
		mainMirrors: input.mirrors.records,
		expectedMainSessionIds: input.mirrors.expectedMainSessionIds,
		duplicateMirrorIds: input.mirrors.duplicateMirrorIds,
		mainWindow: input.mainWindow ? toPart(input.mainWindow) : null,
		insightsWindow: input.insightsWindow ? toPart(input.insightsWindow) : null,
		insightsWindowOpen: input.insightsWindowOpen,
		rendererStale: isStale(input.mainWindow, input.ts),
		insightsWindowStale:
			input.insightsWindowOpen && isStale(input.insightsWindow, input.ts),
	};
	return {
		eventId: `mem_${input.appRunId}_${input.ts}`,
		kind: "app.memory",
		source: "app",
		origin: "app-managed",
		tsPrecision: "exact",
		eventTs: input.ts,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 0,
		subjectId: null,
		appRunId: input.appRunId,
		payload,
	};
}

export function markerObservation(
	kind: "app.memory.suspend" | "app.memory.resume" | "app.memory.run-end",
	ts: number,
	appRunId: string,
): ObservationInput {
	return {
		eventId: `${kind}_${appRunId}_${ts}`,
		kind,
		source: "app",
		origin: "app-managed",
		tsPrecision: "exact",
		eventTs: ts,
		parserVersion: 1,
		schemaVersion: 1,
		ingestedAt: 0,
		subjectId: null,
		appRunId,
		payload: { v: 1 },
	};
}
