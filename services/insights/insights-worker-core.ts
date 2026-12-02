import type Database from "better-sqlite3";
import type { WhisperStoreReader } from "../plugins/whisper/whisper-store-reader.js";
import { getMeta, setMetaOnce } from "./store/meta.js";
import { utcDay } from "./store/time.js";
import { insertObservation } from "./store/observations.js";
import { getWhisperRuns } from "./store/views.js";
import { getAppTime } from "./store/app-time-view.js";
import { getAppTimeSeries } from "./store/app-time-series.js";
import { getCoverageAnchors } from "./store/coverage-anchors.js";
import { archiveOnce } from "./whisper/archiver.js";
import { OBSERVATION_RETENTION_DAYS, pruneRetention } from "./retention.js";
import { pruneFindings } from "./memory/findings-store.js";
import type { createMemoryMonitor } from "./memory/memory-monitor.js";
import {
	memoryFindings,
	memoryRuns,
	memorySeries,
	memoryTypical,
} from "./memory/memory-queries.js";
import type {
	InsightsQuery,
	InsightsStatus,
	InsightsWorkerToMain,
	MainToInsightsWorker,
} from "./worker-protocol.js";

export interface WorkerCoreDeps {
	db: Database.Database;
	reader: Pick<
		WhisperStoreReader,
		"listCollabIds" | "readAllWorkflows" | "readSchemaVersion"
	>;
	now: () => number;
	post: (msg: InsightsWorkerToMain) => void;
	/**
	 * The memory monitor, when capture runs. The core owns its `boot()`: it is
	 * called once here at construction (posting the first `memoryStatus`), so
	 * the Electron shell must not call it.
	 */
	memory?: ReturnType<typeof createMemoryMonitor>;
}

const HOURLY_MS = 3_600_000;
const DAY_MS = 86_400_000;

type MemoryQuery = Extract<InsightsQuery, { name: `memory${string}` }>;

function isMemoryQuery(query: InsightsQuery): query is MemoryQuery {
	return query.name.startsWith("memory");
}

function errorMessage(e: unknown): string {
	return String((e as Error).message ?? e);
}

/**
 * The insights worker's testable "brain": ticking (archive + prune + status +
 * once-only first-capture signal) and message handling (flush/query/closeStore).
 * Runs on plain Node — no Electron utilityProcess dependency — so it can be
 * exercised directly in unit tests. The Electron shell that wires this to a
 * real utilityProcess and forwards config/setEnabled lives in Task 10.
 */
export function createInsightsWorkerCore(deps: WorkerCoreDeps) {
	// Seed from the store so a worker restarted after a prior first capture does
	// not re-announce it.
	let firstCaptureAnnounced = getMeta(deps.db, "first_capture_at") != null;

	// utcDay of the last SUCCESSFUL prune. The retention cutoff is UTC-day-
	// aligned, so at most one prune per UTC day can ever remove rows — every
	// other tick skips the DELETE entirely (E1). Left unset on failure so a
	// transient error retries next tick instead of silently skipping a day.
	let lastPrunedDay: string | null = null;

	// Attempt-based (unlike the prune marker): thinning is the heaviest job, so
	// a failing run waits an hour rather than retrying every tick.
	let lastHourlyAt: number | null = null;

	const { memory } = deps;
	if (memory) runMemory(() => memory.boot());

	/**
	 * Monitor failures never fail the caller; they surface as `memory` errors
	 * and as a `worker` monitor line (the monitor throttles repeats).
	 */
	function runMemory(fn: () => void): void {
		try {
			fn();
		} catch (e) {
			const message = errorMessage(e);
			deps.post({ kind: "error", scope: "memory", message });
			try {
				memory?.monitor({ source: "worker", message });
			} catch {
				// The log is best-effort; the error above already reached main.
			}
		}
	}

	function memoryQuery(query: MemoryQuery, now: number): unknown {
		switch (query.name) {
			case "memoryRuns":
				return memoryRuns(deps.db, now);
			case "memorySeries":
				return memorySeries(deps.db, query.runId, query.range, now);
			case "memoryFindings":
				return memoryFindings(deps.db, query.runId);
			case "memoryTypical":
				return memoryTypical(deps.db, query.runId, query.hours);
		}
	}

	function status(lastPollAt: number | null): InsightsStatus {
		const fca = getMeta(deps.db, "first_capture_at");
		return {
			lastPollAt,
			firstCaptureAt: fca ? Number(fca) : null,
		};
	}

	function tick(): void {
		const now = deps.now();
		try {
			const res = archiveOnce(deps.db, deps.reader, { nowMs: now });
			const day = utcDay(now);
			if (day !== lastPrunedDay) {
				pruneRetention(deps.db, now);
				// Same UTC-day-aligned cutoff pruneRetention computes.
				const todayStart = Date.parse(`${day}T00:00:00.000Z`);
				pruneFindings(
					deps.db,
					todayStart - OBSERVATION_RETENTION_DAYS * DAY_MS,
				);
				lastPrunedDay = day;
			}
			deps.post({ kind: "status", status: status(now) });
			if (res.firstCaptureAt != null && !firstCaptureAnnounced) {
				firstCaptureAnnounced = true;
				deps.post({ kind: "firstCapture" });
			}
		} catch (e) {
			deps.post({
				kind: "error",
				scope: "tick",
				message: String((e as Error).message ?? e),
			});
		}
		if (memory && (lastHourlyAt === null || now - lastHourlyAt >= HOURLY_MS)) {
			lastHourlyAt = now;
			runMemory(() => memory.hourly());
		}
	}

	function handleMessage(msg: MainToInsightsWorker): void {
		switch (msg.kind) {
			case "flush":
				tick();
				return;
			case "query": {
				try {
					if (isMemoryQuery(msg.query)) {
						deps.post({
							kind: "memoryResult",
							requestId: msg.requestId,
							result: memoryQuery(msg.query, deps.now()),
						});
						return;
					}
					if (msg.query.name === "appTime") {
						deps.post({
							kind: "appTimeResult",
							requestId: msg.requestId,
							result: getAppTime(deps.db, msg.query.range),
						});
						return;
					}
					if (msg.query.name === "appTimeSeries") {
						deps.post({
							kind: "seriesResult",
							requestId: msg.requestId,
							result: getAppTimeSeries(deps.db, msg.query.bucketEdgesMs),
						});
						return;
					}
					if (msg.query.name === "coverageAnchors") {
						deps.post({
							kind: "anchorsResult",
							requestId: msg.requestId,
							result: getCoverageAnchors(deps.db),
						});
						return;
					}
					deps.post({
						kind: "queryResult",
						requestId: msg.requestId,
						result: getWhisperRuns(deps.db, msg.query.range),
					});
				} catch (e) {
					// Correlated failure (spec §4.1): the pending promise on the host
					// side must learn about this — an uncorrelated {kind:"error"} is
					// invisible to it.
					deps.post({
						kind: "queryError",
						requestId: msg.requestId,
						message: String((e as Error).message ?? e),
					});
				}
				return;
			}
			// Live producer delivery (spec §6): ONE transaction covering the insert
			// and the first_capture_at marker, then ack. Because it is atomic, a
			// crash leaves the store fully-before or fully-after — never a row
			// without its marker — so a replay is a clean no-op or a clean write.
			// The memory monitor's `ingest` runs inside the transaction (a sample
			// already represented by an aggregate is never inserted); its `apply`
			// runs after the ack, so a monitor failure cannot hold the event back.
			case "producerEvent": {
				let wrote: boolean;
				try {
					const tx = deps.db.transaction(() => {
						const skip = memory?.ingest(msg.observation) === false;
						// `ingestedAt` is stamped HERE: only the worker knows when the row
						// actually landed (main sends a 0 placeholder).
						const inserted = skip
							? false
							: insertObservation(deps.db, {
									...msg.observation,
									ingestedAt: deps.now(),
								});
						if (inserted)
							setMetaOnce(deps.db, "first_capture_at", String(deps.now()));
						return inserted;
					});
					wrote = tx();
					// Ack ONLY after the transaction commits.
					deps.post({ kind: "ack", eventId: msg.eventId });
				} catch (e) {
					// No ack: a rejected event stays buffered (bounded by the outbox cap)
					// rather than being silently reported as written.
					deps.post({
						kind: "error",
						scope: "producerEvent",
						message: String((e as Error).message ?? e),
					});
					return;
				}
				if (memory) runMemory(() => memory.apply(msg.observation, wrote));
				return;
			}
			case "memoryAck":
				if (memory) runMemory(() => memory.ack(msg.findingId));
				return;
			case "memoryMonitor":
				if (memory) runMemory(() => memory.monitor(msg.detail));
				return;
			case "memorySeedFindingForTest":
				if (memory) runMemory(() => memory.seedFindingForTest());
				return;
			case "closeStore": {
				try {
					deps.db.close();
				} finally {
					deps.post({ kind: "storeClosed", requestId: msg.requestId });
				}
				return;
			}
			case "config":
			case "setEnabled":
				// Handled by the Electron shell (Task 10); no-op at the core level.
				return;
		}
	}

	return { handleMessage, tick, status };
}
