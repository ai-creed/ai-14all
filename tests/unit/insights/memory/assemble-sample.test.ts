import { describe, expect, expectTypeOf, it } from "vitest";
import type { RendererMemoryReport } from "../../../../shared/models/memory-report.js";
import {
	RENDERER_STALE_MS,
	assembleMemorySample,
	markerObservation,
	type HeldRendererPart,
} from "../../../../services/insights/memory/assemble-sample.js";
import {
	AppMemoryMarkerPayload,
	AppMemoryPayload,
	type RendererPart,
} from "../../../../services/insights/memory/memory-payloads.js";
import { rendererPartFixture, sampleFixture } from "./fixtures.js";

const TS = 5_000_000;

function held(receivedAt: number): HeldRendererPart {
	const part = rendererPartFixture();
	return {
		receivedAt,
		metrics: {
			pid: part.pid,
			privateBytes: part.privateBytes,
			heapUsedBytes: part.heapUsedBytes,
			heapTotalBytes: part.heapTotalBytes,
			blinkAllocatedBytes: part.blinkAllocatedBytes,
			blinkTotalBytes: part.blinkTotalBytes,
		},
		report: { entries: part.entries, expected: part.expected },
	};
}

function assemble(
	overrides: Partial<Parameters<typeof assembleMemorySample>[0]> = {},
) {
	const base = sampleFixture();
	return assembleMemorySample({
		ts: TS,
		appRunId: "run-1",
		processes: base.processes,
		main: base.main,
		mirrors: {
			records: base.mainMirrors,
			expectedMainSessionIds: base.expectedMainSessionIds,
			duplicateMirrorIds: base.duplicateMirrorIds,
		},
		mainWindow: held(TS - 1_000),
		insightsWindow: null,
		insightsWindowOpen: false,
		...overrides,
	});
}

describe("assembleMemorySample", () => {
	it("produces an app.memory observation whose payload parses", () => {
		const obs = assemble();
		expect(obs).toMatchObject({
			eventId: `mem_run-1_${TS}`,
			kind: "app.memory",
			source: "app",
			origin: "app-managed",
			tsPrecision: "exact",
			eventTs: TS,
			parserVersion: 1,
			schemaVersion: 1,
			ingestedAt: 0,
			subjectId: null,
			appRunId: "run-1",
		});
		const payload = AppMemoryPayload.parse(obs.payload);
		expect(payload.mainWindow?.reportedAt).toBe(TS - 1_000);
		expect(payload.mainWindow?.entries).toEqual(rendererPartFixture().entries);
		expect(payload.rendererStale).toBe(false);
	});

	it("is not stale at exactly 90 000 ms and stale at 90 001 ms", () => {
		expect(RENDERER_STALE_MS).toBe(90_000);
		const fresh = assemble({ mainWindow: held(TS - 90_000) });
		expect(fresh.payload.rendererStale).toBe(false);
		const stale = assemble({ mainWindow: held(TS - 90_001) });
		expect(stale.payload.rendererStale).toBe(true);
	});

	it("treats a missing main-window part as stale with mainWindow null", () => {
		const obs = assemble({ mainWindow: null });
		expect(obs.payload.mainWindow).toBeNull();
		expect(obs.payload.rendererStale).toBe(true);
		AppMemoryPayload.parse(obs.payload);
	});

	it("never marks a closed insights window stale", () => {
		const obs = assemble({ insightsWindow: null, insightsWindowOpen: false });
		expect(obs.payload.insightsWindowStale).toBe(false);
	});

	it("marks an open insights window stale when no part or an old part", () => {
		expect(
			assemble({ insightsWindowOpen: true }).payload.insightsWindowStale,
		).toBe(true);
		const old = assemble({
			insightsWindowOpen: true,
			insightsWindow: held(TS - 90_001),
		});
		expect(old.payload.insightsWindowStale).toBe(true);
		const fresh = assemble({
			insightsWindowOpen: true,
			insightsWindow: held(TS - 90_000),
		});
		expect(fresh.payload.insightsWindowStale).toBe(false);
		expect(AppMemoryPayload.parse(fresh.payload).insightsWindow).not.toBeNull();
	});

	it("is deterministic", () => {
		expect(assemble()).toEqual(assemble());
	});

	it("report entries are assignable to RendererPart entries", () => {
		expectTypeOf<RendererMemoryReport["entries"]>().toMatchTypeOf<
			RendererPart["entries"]
		>();
	});
});

describe("markerObservation", () => {
	it.each([
		"app.memory.suspend",
		"app.memory.resume",
		"app.memory.run-end",
	] as const)("builds %s", (kind) => {
		const obs = markerObservation(kind, TS, "run-1");
		expect(obs).toMatchObject({
			eventId: `${kind}_run-1_${TS}`,
			kind,
			source: "app",
			origin: "app-managed",
			tsPrecision: "exact",
			eventTs: TS,
			appRunId: "run-1",
		});
		AppMemoryMarkerPayload.parse(obs.payload);
	});
});
