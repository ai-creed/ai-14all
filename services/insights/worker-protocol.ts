import type { Completeness, WhisperRunRow } from "./store/views.js";
import type { ObservationInput } from "./store/observations.js";
import type { MemoryStatus } from "./memory/rule-engine.js";

export interface InsightsWorkerConfig {
	userDataDir: string;
	whisperDbPath: string | null;
	pollIntervalMs: number;
	/**
	 * `read-only` serves memory reads while capture is off: no tick, no
	 * migrate, DB opened readonly. Absent means `capture`.
	 */
	mode?: "capture" | "read-only";
}

/** A `monitor` line for the memory warning log, raised outside the worker. */
export interface MemoryMonitorDetail {
	source: "sampler" | "worker" | "footprint";
	message: string;
	ms?: number;
}

// Slimmed to the fields with a consumer (E1): the host reads firstCaptureAt
// for the notice re-drive; lastPollAt is the liveness stamp. The old
// observationCount / whisperAvailable fields cost a COUNT(*) and a whisper-DB
// enumeration per 3s tick and had no reader anywhere.
export interface InsightsStatus {
	lastPollAt: number | null;
	firstCaptureAt: number | null;
}

/** Aggregated app-time read result (spec §7). */
export interface AppTimeResult {
	focusedMs: number;
	engagedMs: number;
	completeness: Completeness;
}

/** Bucketed app-time series result (spec §4.3). */
export interface AppTimeSeriesResult {
	buckets: Array<{ startMs: number; focusedMs: number; engagedMs: number }>;
	completeness: Completeness;
}

/** Retention/coverage anchors result (spec §4.5). */
export interface CoverageAnchorsResult {
	firstCaptureAt: number | null;
	appRetainedSinceMs: number | null;
	runsRetainedSinceMs: number | null;
}

export type InsightsQuery =
	| { name: "whisperRuns"; range: { fromMs: number; toMs: number } }
	| { name: "appTime"; range: { fromMs: number; toMs: number } }
	| { name: "appTimeSeries"; bucketEdgesMs: number[] }
	| { name: "coverageAnchors" }
	| { name: "memoryRuns" }
	| { name: "memorySeries"; runId: string; range: "1h" | "24h" | "run" }
	| { name: "memoryFindings"; runId: string }
	| { name: "memoryTypical"; runId: string; hours: number[] };

export type MainToInsightsWorker =
	| { kind: "config"; config: InsightsWorkerConfig }
	| { kind: "setEnabled"; enabled: boolean }
	| { kind: "closeStore"; requestId: string }
	| { kind: "query"; requestId: string; query: InsightsQuery }
	// Live-producer delivery (spec §6). The worker inserts it in one transaction
	// and acks by id only after that transaction commits.
	| { kind: "producerEvent"; eventId: string; observation: ObservationInput }
	| { kind: "flush" }
	| { kind: "memoryAck"; findingId: string }
	| { kind: "memoryMonitor"; detail: MemoryMonitorDetail }
	| { kind: "memorySeedFindingForTest" };

export type InsightsWorkerToMain =
	| { kind: "status"; status: InsightsStatus }
	| {
			kind: "queryResult";
			requestId: string;
			result: { runs: WhisperRunRow[]; completeness: Completeness };
	  }
	// A separate kind (rather than widening `queryResult`) keeps the Phase-1
	// whisper read contract and its tests untouched.
	| { kind: "appTimeResult"; requestId: string; result: AppTimeResult }
	| { kind: "seriesResult"; requestId: string; result: AppTimeSeriesResult }
	| { kind: "anchorsResult"; requestId: string; result: CoverageAnchorsResult }
	| { kind: "memoryStatus"; status: MemoryStatus }
	| { kind: "memoryResult"; requestId: string; result: unknown }
	| { kind: "ack"; eventId: string }
	| { kind: "storeClosed"; requestId: string }
	| { kind: "firstCapture" }
	| { kind: "error"; scope: string; message: string }
	// Correlated query failure (spec §4.1): the pending promise on the host
	// side needs the requestId to resolve/reject the right call — an
	// uncorrelated `error` is invisible to it.
	| { kind: "queryError"; requestId: string; message: string };
