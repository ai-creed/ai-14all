import type Database from "better-sqlite3";
import { getMeta, setMeta } from "../store/meta.js";
import {
	insertObservation,
	type ObservationInput,
} from "../store/observations.js";
import {
	ackFinding,
	loadOpenFindings,
	upsertFinding,
} from "./findings-store.js";
import { footprintCarry } from "./footprint-carry.js";
import type { runFootprint } from "./footprint-probe.js";
import {
	AppMemoryWindowPayload,
	MEMORY_KINDS,
	type AppMemory,
	type AppMemoryAgg,
	type AppMemoryFootprint,
	type AppMemoryWindow,
	type ProcessMetric,
} from "./memory-payloads.js";
import { memoryTypical } from "./memory-queries.js";
import { noteMemoryRewrite } from "./memory-revision.js";
import { MEMORY_RULES } from "./memory-rules.js";
import { MemoryWarningLog } from "./memory-warning-log.js";
import {
	createRuleEngine,
	findingId,
	type EngineSampleInput,
	type EngineStateSnapshot,
	type Finding,
	type MemoryStatus,
	type Transition,
	type TransitionContext,
} from "./rule-engine.js";
import { createRunTracker, runEndsFor, type RunEvent } from "./run-tracker.js";
import { isRepresented, thinMemory } from "./thinning.js";
import { resolveSampleTotals, type FootprintCarry } from "./totals.js";
import type {
	InsightsWorkerToMain,
	MemoryMonitorDetail,
} from "../worker-protocol.js";
import {
	createWindowAccumulator,
	lateSampleWindow,
	mergeLateSample,
	windowsClosedBefore,
	type WindowInput,
} from "./trend-windows.js";

/**
 * A late sample older than this reaches rule state only through the trend
 * windows it changes; it is also the spacing of rule-state checkpoints.
 */
const RESTORE_MS = 3_600_000;
const HOUR_MS = 3_600_000;
const MARKERS: Record<string, RunEvent["kind"]> = {
	"app.memory.suspend": "suspend",
	"app.memory.resume": "resume",
	"app.memory.run-end": "run-end",
};
const EMPTY_CONTEXT: TransitionContext = {
	totalMB: 0,
	rendererMB: 0,
	mainMB: 0,
	sessions: 0,
	rendererStale: false,
};
const EMPTY_STATE: EngineStateSnapshot = {
	asOfTs: null,
	streaks: [],
	falseTimers: [],
	context: EMPTY_CONTEXT,
};
const KIND_LIST = MEMORY_KINDS.map((k) => `'${k}'`).join(",");
const EVENT_KINDS =
	"'app.memory','app.memory.suspend','app.memory.resume','app.memory.run-end'";

interface RawSample {
	ts: number;
	sample: AppMemory;
}

interface RunState {
	id: string;
	firstTs: number;
	tracker: ReturnType<typeof createRunTracker>;
	acc: ReturnType<typeof createWindowAccumulator>;
	/** Mirror of the accumulator's in-progress inputs, to reopen it at a new index. */
	pending: WindowInput[];
	/** Closed, persisted windows. */
	windows: AppMemoryWindow[];
	/** Every sample ts held by a window or the in-progress window. */
	applied: Set<number>;
	newestTs: number;
	lastProbeTs: number | null;
	probeFailureLogged: boolean;
	ended: boolean;
	typical: Map<number, EngineSampleInput["typical"]>;
	/**
	 * Durable rule state (see saveCheckpoints): at most an anchor taken at least
	 * RESTORE_MS before the newest sample, then a pivot, oldest first.
	 */
	checkpoints: EngineStateSnapshot[];
	/** Checkpoints from this ts on lack a late sample until the engine is rebuilt. */
	rebuildFrom: number;
	/**
	 * Oldest stored sample boot found in no persisted window: never applied, or
	 * in the in-progress window, so the checkpoints may lack it.
	 */
	unappliedFrom: number;
	/** asOf of the newest checkpoint in the stored rule-state row. */
	durableUpTo: number;
	/**
	 * Oldest sample in rule state that a stored checkpoint (asOf >= it) may
	 * lack with no stored `rebuildFrom` covering it. A window holding a sample
	 * from here on is stored only together with that marker.
	 */
	unmarkedFrom: number;
	/** False while a boot fallback loads the run: windows stay in memory. */
	persist: boolean;
}

function asOf(c: EngineStateSnapshot): number {
	return c.asOfTs ?? Number.NEGATIVE_INFINITY;
}

function isObject(x: unknown): x is Record<string, unknown> {
	return typeof x === "object" && x !== null;
}

function isKeyedList(x: unknown): boolean {
	return Array.isArray(x) && x.every((e) => isObject(e) && isObject(e.key));
}

function isCheckpoint(c: unknown): c is EngineStateSnapshot {
	return (
		isObject(c) &&
		(c.asOfTs === null || typeof c.asOfTs === "number") &&
		isKeyedList(c.streaks) &&
		isKeyedList(c.falseTimers) &&
		isObject(c.context)
	);
}

function ruleStateKey(runId: string): string {
	return `memory_rule_state:${runId}`;
}

function errorText(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

function newRun(id: string, firstTs: number, startIndex = 0): RunState {
	return {
		id,
		firstTs,
		tracker: createRunTracker(id),
		acc: createWindowAccumulator(id, startIndex),
		pending: [],
		windows: [],
		applied: new Set(),
		newestTs: Number.NEGATIVE_INFINITY,
		lastProbeTs: null,
		probeFailureLogged: false,
		ended: false,
		typical: new Map(),
		checkpoints: [EMPTY_STATE],
		rebuildFrom: Number.POSITIVE_INFINITY,
		unappliedFrom: Number.POSITIVE_INFINITY,
		durableUpTo: Number.NEGATIVE_INFINITY,
		unmarkedFrom: Number.POSITIVE_INFINITY,
		persist: true,
	};
}

function newestAsOf(checkpoints: EngineStateSnapshot[]): number {
	return Math.max(Number.NEGATIVE_INFINITY, ...checkpoints.map(asOf));
}

function probePids(sample: AppMemory): ProcessMetric[] {
	const renderers = new Set<number>();
	for (const part of [sample.mainWindow, sample.insightsWindow]) {
		if (part) renderers.add(part.pid);
	}
	return sample.processes.filter(
		(p) => p.type !== "Browser" && p.type !== "Tab" && !renderers.has(p.pid),
	);
}

export function createMemoryMonitor(deps: {
	db: Database.Database;
	logsDir: string;
	now(): number;
	runFootprint: typeof runFootprint;
	post(msg: Extract<InsightsWorkerToMain, { kind: "memoryStatus" }>): void;
	readOnly?: boolean;
}) {
	const { db } = deps;
	const log = new MemoryWarningLog({ logsDir: deps.logsDir });
	let current: RunState | null = null;
	let engine = createRuleEngine({ appRunId: "" });
	let ended = new Set<string>();
	let dirty = false;
	/** The last boot kept reconciled windows in memory only (see loadOpenRun). */
	let bootUnsaved = false;
	let lastStatus: string | null = null;
	/** `worker` monitor lines already written, keyed by run and message. */
	const workerLines = new Set<string>();
	/** Runs whose rule-state write failure is already logged. */
	const stateWriteLogged = new Set<string>();
	/** Test-seeded findings: outside the rule engine, open until acked or run end. */
	let seeded: Finding[] = [];

	// ---- reads ----------------------------------------------------------

	function rawSamples(
		runId: string,
		sinceTs = Number.NEGATIVE_INFINITY,
	): RawSample[] {
		const rows = db
			.prepare(
				`SELECT event_ts, payload FROM observations
				WHERE kind = 'app.memory' AND app_run_id = ? AND event_ts >= ?
				ORDER BY event_ts`,
			)
			.all(runId, sinceTs) as { event_ts: number; payload: string }[];
		return rows.map((r) => ({
			ts: r.event_ts,
			sample: JSON.parse(r.payload) as AppMemory,
		}));
	}

	/** A tracker over the run's markers and every stored sample ts, with each sample's gap flag. */
	function freshTracker(runId: string, skipTs: number | null) {
		const events: RunEvent[] = [];
		const rows = db
			.prepare(
				`SELECT kind, event_ts, payload FROM observations
				WHERE app_run_id = ? AND kind IN (${EVENT_KINDS}, 'app.memory.agg')`,
			)
			.all(runId) as { kind: string; event_ts: number; payload: string }[];
		for (const r of rows) {
			if (r.kind === "app.memory.agg") {
				const agg = JSON.parse(r.payload) as AppMemoryAgg;
				for (const ts of agg.sampleTs) events.push({ kind: "sample", ts });
			} else if (r.kind === "app.memory") {
				if (r.event_ts !== skipTs)
					events.push({ kind: "sample", ts: r.event_ts });
			} else events.push({ kind: MARKERS[r.kind]!, ts: r.event_ts });
		}
		events.sort((a, b) => a.ts - b.ts);
		const tracker = createRunTracker(runId);
		const gaps = new Map<number, boolean>();
		for (const e of events) {
			const { gap } = tracker.push(e);
			if (e.kind === "sample") gaps.set(e.ts, gap);
		}
		return { tracker, gaps };
	}

	/** The carry a sample at `ts` with `processes` receives (see footprint-carry.ts). */
	function carryAt(
		runId: string,
		ts: number,
		processes: readonly ProcessMetric[],
	): FootprintCarry {
		const row = db
			.prepare(
				`SELECT event_ts, payload FROM observations
				WHERE kind = 'app.memory.footprint' AND app_run_id = ? AND event_ts < ?
				AND json_extract(payload, '$.failed') = 0
				ORDER BY event_ts DESC LIMIT 1`,
			)
			.get(runId, ts) as { event_ts: number; payload: string } | undefined;
		const probe = row && {
			ts: row.event_ts,
			results: (JSON.parse(row.payload) as AppMemoryFootprint).results,
		};
		return footprintCarry(probe ?? null, ts, processes);
	}

	function typicalFor(
		run: RunState,
		awakeMs: number,
	): EngineSampleInput["typical"] {
		const hour = Math.floor(awakeMs / HOUR_MS);
		if (!run.typical.has(hour)) {
			const band = memoryTypical(db, run.id, [hour])[0];
			run.typical.set(
				hour,
				band ? { p25: band.p25, p75: band.p75, runs: band.runs } : null,
			);
		}
		return run.typical.get(hour)!;
	}

	function inputs(run: RunState, s: RawSample, gap: boolean, awakeMs: number) {
		const totals = resolveSampleTotals(
			s.sample,
			carryAt(run.id, s.ts, s.sample.processes),
		);
		const window: WindowInput = {
			ts: s.ts,
			awakeMs,
			gap,
			totals,
			rendererStale: s.sample.rendererStale,
		};
		// Lazy: the typical baseline is a DB scan that window-only callers skip.
		const engineInput = (): EngineSampleInput => ({
			ts: s.ts,
			gap,
			sample: s.sample,
			totals,
			// Replay must not see windows that closed after this sample.
			windows: windowsClosedBefore(run.windows, s.ts),
			nowAwakeMs: awakeMs,
			typical: typicalFor(run, awakeMs),
		});
		return { window, engineInput };
	}

	// ---- writes ---------------------------------------------------------

	/**
	 * Stores a window. One holding an unmarked sample commits with the marker,
	 * or not at all: the monitor then goes dirty and rebuilds from the DB.
	 * Skipped during a fallback boot, which leaves the monitor dirty instead.
	 */
	function persistWindow(run: RunState, w: AppMemoryWindow): void {
		if (!run.persist) return;
		if (!w.sampleTs.some((ts) => ts >= run.unmarkedFrom)) {
			writeWindow(run.id, w);
			return;
		}
		try {
			db.transaction(() => {
				writeRuleState(run, Math.min(run.rebuildFrom, run.unmarkedFrom));
				writeWindow(run.id, w);
			})();
		} catch (e) {
			dirty = true;
			workerLine(run.id, `window not saved: ${errorText(e)}`);
		}
	}

	function writeWindow(runId: string, w: AppMemoryWindow): void {
		const eventId = `memwin_${runId}_${w.windowIndex}`;
		const wrote = insertObservation(db, {
			eventId,
			kind: "app.memory.window",
			source: "app",
			origin: "app-managed",
			tsPrecision: "derived",
			eventTs: w.tsStart,
			parserVersion: 1,
			schemaVersion: 1,
			ingestedAt: deps.now(),
			subjectId: null,
			appRunId: runId,
			payload: w,
		});
		if (!wrote) {
			db.prepare(
				"UPDATE observations SET payload = ?, event_ts = ? WHERE event_id = ?",
			).run(
				JSON.stringify(AppMemoryWindowPayload.parse(w)),
				w.tsStart,
				eventId,
			);
			noteMemoryRewrite(db, runId);
		}
	}

	function addToWindows(run: RunState, input: WindowInput): void {
		const closed = run.acc.add(input);
		if (closed.length > 0) run.pending = [input];
		else run.pending.push(input);
		for (const w of closed) {
			persistWindow(run, w);
			run.windows.push(w);
		}
		run.applied.add(input.ts);
	}

	function closeInProgress(run: RunState): void {
		const w = run.acc.closeOnSuspend();
		run.pending = [];
		if (!w) return;
		persistWindow(run, w);
		run.windows.push(w);
	}

	/**
	 * Merges a late sample; returns the closed window it changed or created.
	 * A closed window is written before memory changes, so a failed write
	 * leaves the run as it was.
	 */
	function mergeLate(
		run: RunState,
		input: WindowInput,
	): AppMemoryWindow | null {
		if (run.acc.mergeLate(input) === "in-progress") {
			run.applied.add(input.ts);
			run.pending.push(input);
			return null;
		}
		const i = run.windows.findIndex(
			(w) => w.tsStart <= input.ts && input.ts <= w.tsEnd,
		);
		if (i !== -1) {
			const merged = mergeLateSample(run.windows[i]!, input);
			if (merged) persistWindow(run, merged);
			run.applied.add(input.ts);
			if (!merged) return null;
			run.windows[i] = merged;
			return merged;
		}
		// Own partial window; the in-progress window moves to the next index.
		const index = run.acc.nextIndex();
		const own = lateSampleWindow(input, index);
		persistWindow(run, own);
		run.applied.add(input.ts);
		run.windows.push(own);
		run.acc = createWindowAccumulator(run.id, index + 1);
		run.acc.reopen(run.pending);
		return own;
	}

	function logTransition(
		t: Pick<Transition, "event" | "finding" | "context">,
		ts: number,
	): void {
		const f = t.finding;
		log.append({
			ts,
			event: t.event,
			findingId: f.findingId,
			rule: f.rule,
			severity: f.severity,
			appRunId: f.appRunId,
			process: f.process,
			evidence: f.evidence,
			context: t.context,
		});
	}

	function emit(transitions: Transition[], ts: number): void {
		for (const t of transitions) {
			upsertFinding(db, t.finding);
			logTransition(t, ts);
		}
		postStatus();
	}

	function currentStatus(): MemoryStatus {
		const base = engine.status();
		const open = { ...base.open };
		const unacked = { ...base.unacked };
		for (const f of seeded) {
			open[f.severity] += 1;
			if (f.acknowledgedAt === null && f.severity !== "notice") {
				unacked[f.severity] += 1;
			}
		}
		const level =
			unacked.critical > 0
				? "critical"
				: unacked.warning > 0
					? "warning"
					: null;
		return { level, unacked, open };
	}

	function postStatus(): void {
		const status = currentStatus();
		const key = JSON.stringify(status);
		if (key === lastStatus) return;
		lastStatus = key;
		deps.post({ kind: "memoryStatus", status });
	}

	function monitorLine(appRunId: string, detail: MemoryMonitorDetail): void {
		log.append({ ts: deps.now(), event: "monitor", appRunId, detail });
	}

	/** A `worker` monitor line, once per run and message. */
	function workerLine(appRunId: string, message: string): void {
		const key = `${appRunId}\u0000${message}`;
		if (workerLines.has(key)) return;
		workerLines.add(key);
		monitorLine(appRunId, { source: "worker", message });
	}

	// ---- durable rule state ----------------------------------------------

	/** Empty for a missing row; also `unreadable` when a stored row is unusable. */
	function readRuleState(runId: string): {
		checkpoints: EngineStateSnapshot[];
		rebuildFrom: number;
		unreadable: boolean;
	} {
		const none = (unreadable: boolean) => ({
			checkpoints: [],
			rebuildFrom: Number.POSITIVE_INFINITY,
			unreadable,
		});
		let raw: string | null;
		let parsed: unknown;
		try {
			raw = getMeta(db, ruleStateKey(runId));
			if (raw === null) return none(false);
			parsed = JSON.parse(raw);
		} catch {
			return none(true);
		}
		const state = parsed as {
			v?: unknown;
			checkpoints?: unknown;
			rebuildFrom?: unknown;
		} | null;
		if (
			state?.v !== 1 ||
			!Array.isArray(state.checkpoints) ||
			!state.checkpoints.every(isCheckpoint) ||
			!(state.rebuildFrom == null || typeof state.rebuildFrom === "number")
		) {
			return none(true);
		}
		return {
			checkpoints: state.checkpoints,
			rebuildFrom: state.rebuildFrom ?? Number.POSITIVE_INFINITY,
			unreadable: false,
		};
	}

	function ruleStateWriteFailed(runId: string, e: unknown): void {
		if (stateWriteLogged.has(runId)) return;
		stateWriteLogged.add(runId);
		monitorLine(runId, {
			source: "worker",
			message: `rule state not saved: ${e instanceof Error ? e.message : String(e)}`,
		});
	}

	/**
	 * One small upsert of the run's checkpoints with `rebuildFrom`; throws.
	 * The in-memory checkpoints hold every sample in rule state except those
	 * from `run.rebuildFrom` on, so once stored nothing is unmarked.
	 */
	function writeRuleState(run: RunState, rebuildFrom: number): void {
		setMeta(
			db,
			ruleStateKey(run.id),
			JSON.stringify({
				v: 1,
				checkpoints: run.checkpoints,
				rebuildFrom: Number.isFinite(rebuildFrom) ? rebuildFrom : null,
			}),
		);
		run.durableUpTo = newestAsOf(run.checkpoints);
		run.unmarkedFrom = Number.POSITIVE_INFINITY;
	}

	/**
	 * Post-commit and best-effort: on failure boot falls back to an older
	 * checkpoint or the RESTORE_MS replay.
	 */
	function saveCheckpoints(run: RunState): void {
		try {
			writeRuleState(run, run.rebuildFrom);
		} catch (e) {
			ruleStateWriteFailed(run.id, e);
		}
	}

	function dropCheckpoints(runId: string): void {
		try {
			db.prepare("DELETE FROM meta WHERE key = ?").run(ruleStateKey(runId));
		} catch (e) {
			ruleStateWriteFailed(runId, e);
		}
	}

	/** Drops every run's rule state except the open run's (one statement at boot). */
	function dropEndedCheckpoints(openRunId: string | null): void {
		try {
			db.prepare(
				"DELETE FROM meta WHERE key LIKE 'memory_rule_state:%' AND key <> ?",
			).run(openRunId === null ? "" : ruleStateKey(openRunId));
		} catch (e) {
			ruleStateWriteFailed(openRunId ?? "", e);
		}
	}

	/** Moves the pivot to the anchor slot once it is RESTORE_MS old; true when changed. */
	function advanceCheckpoints(run: RunState, ts: number): boolean {
		const pivot = run.checkpoints.at(-1);
		if (pivot && asOf(pivot) > ts - RESTORE_MS) return false;
		run.checkpoints = pivot ? [pivot, engine.snapshot()] : [engine.snapshot()];
		return true;
	}

	/** True while every sample after `c` is still stored raw (not thinned). */
	function rawSince(runId: string, c: EngineStateSnapshot): boolean {
		const since = c.asOfTs ?? Number.MIN_SAFE_INTEGER;
		const row = db
			.prepare(
				`SELECT 1 FROM observations o, json_each(o.payload, '$.sampleTs') j
				WHERE o.kind = 'app.memory.agg' AND o.app_run_id = ?
				AND o.event_ts > ? AND j.value > ? LIMIT 1`,
			)
			.get(runId, since - MEMORY_RULES.aggBucketMs, since);
		return row === undefined;
	}

	/**
	 * The newest checkpoint a rebuild for a sample at `lateTs` can start from:
	 * taken before it, or for a sample older than RESTORE_MS (which moves only
	 * trend windows) the anchor. Null when none is usable.
	 */
	function baseFor(run: RunState, lateTs: number): EngineStateSnapshot | null {
		const limit = Math.max(lateTs - 1, run.newestTs - RESTORE_MS);
		const base = run.checkpoints.filter((c) => asOf(c) <= limit).at(-1);
		return base && rawSince(run.id, base) ? base : null;
	}

	// ---- run state ------------------------------------------------------

	/**
	 * Rebuilds a run from the DB, applying every stored sample no window holds;
	 * the windows it changes are stored unless `persist` is false.
	 */
	function loadRun(
		runId: string,
		firstTs: number,
		skipTs: number | null,
		persist = true,
	): RunState {
		const windows = (
			db
				.prepare(
					"SELECT payload FROM observations WHERE kind = 'app.memory.window' AND app_run_id = ?",
				)
				.all(runId) as { payload: string }[]
		).map((r) => JSON.parse(r.payload) as AppMemoryWindow);
		let next = 0;
		let lastEnd = Number.NEGATIVE_INFINITY;
		for (const w of windows) {
			next = Math.max(next, w.windowIndex + 1);
			lastEnd = Math.max(lastEnd, w.tsEnd);
		}
		const run = newRun(runId, firstTs, next);
		run.persist = persist;
		run.windows = windows;
		for (const w of windows) for (const ts of w.sampleTs) run.applied.add(ts);
		const { tracker, gaps } = freshTracker(runId, skipTs);
		run.tracker = tracker;
		run.ended = tracker.ended();

		const missing = rawSamples(runId).filter(
			(s) => s.ts !== skipTs && !run.applied.has(s.ts),
		);
		if (missing.length > 0) run.unappliedFrom = missing[0]!.ts;
		for (const s of missing.filter((m) => m.ts > lastEnd)) {
			addToWindows(
				run,
				inputs(run, s, gaps.get(s.ts) ?? false, tracker.awakeAt(s.ts)).window,
			);
		}
		for (const s of missing.filter((m) => m.ts <= lastEnd)) {
			mergeLate(run, inputs(run, s, false, tracker.awakeAt(s.ts)).window);
		}
		for (const ts of run.applied) run.newestTs = Math.max(run.newestTs, ts);

		const probes = db
			.prepare(
				`SELECT MAX(event_ts) AS last, MAX(json_extract(payload, '$.failed')) AS failed
				FROM observations WHERE kind = 'app.memory.footprint' AND app_run_id = ?`,
			)
			.get(runId) as { last: number | null; failed: number | null };
		run.lastProbeTs = probes.last;
		run.probeFailureLogged = probes.failed === 1;
		run.persist = true;
		return run;
	}

	/**
	 * Loads the open run with its stored rule state. Samples boot applies that
	 * a stored checkpoint may lack commit with their `rebuildFrom` marker, so a
	 * failed engine rebuild cannot leave them in a window that checkpoint
	 * lacks. If that transaction fails, boot's windows stay in memory, the
	 * samples stay unmarked (see persistWindow) and the monitor stays dirty, so
	 * the next sample or hourly pass retries the reconciliation.
	 */
	function loadOpenRun(
		runId: string,
		firstTs: number,
		skipTs: number | null,
	): RunState {
		const state = readRuleState(runId);
		if (state.unreadable) {
			monitorLine(runId, {
				source: "worker",
				message: "rule state unreadable; replaying the last 60 min",
			});
		}
		const withState = (run: RunState) => {
			run.checkpoints = state.checkpoints;
			run.rebuildFrom = state.rebuildFrom;
			run.durableUpTo = newestAsOf(state.checkpoints);
			return run;
		};
		const unmarked = (run: RunState) =>
			run.unappliedFrom < run.rebuildFrom &&
			run.unappliedFrom <= run.durableUpTo;
		try {
			return db.transaction(() => {
				const run = withState(loadRun(runId, firstTs, skipTs));
				if (unmarked(run)) {
					writeRuleState(run, run.unappliedFrom);
					run.rebuildFrom = run.unappliedFrom;
				}
				return run;
			})();
		} catch (e) {
			workerLine(runId, `boot windows not saved: ${errorText(e)}`);
			bootUnsaved = true;
			const run = withState(loadRun(runId, firstTs, skipTs, false));
			if (unmarked(run)) run.unmarkedFrom = run.unappliedFrom;
			return run;
		}
	}

	/**
	 * Engine rebuild from open findings plus the newest checkpoint that predates
	 * `lateTs` (the oldest sample it may lack), then every stored sample after
	 * that checkpoint, in ts order. Without a usable checkpoint it replays the
	 * last RESTORE_MS from empty state. The rebuilt checkpoints are saved.
	 * Silent, unless `evaluateNewest`: then the newest sample is evaluated live,
	 * so a late sample that completes a streak opens it once (findings already
	 * open or resolved are not re-emitted).
	 */
	function restoreEngine(
		run: RunState,
		skipTs: number | null = null,
		evaluateNewest = false,
		lateTs = Number.POSITIVE_INFINITY,
	): void {
		const { tracker, gaps } = freshTracker(run.id, skipTs);
		run.tracker = tracker;
		const replayAfter = (base: EngineStateSnapshot | null) => {
			const since = base ? asOf(base) : run.newestTs - RESTORE_MS;
			const recent = new Map<number, RawSample>();
			for (const s of rawSamples(run.id, since)) {
				if (run.applied.has(s.ts) && !(base && s.ts <= since)) {
					recent.set(s.ts, s);
				}
			}
			const replay = [...recent.values()]
				.sort((a, b) => a.ts - b.ts)
				.map((s) =>
					inputs(
						run,
						s,
						gaps.get(s.ts) ?? false,
						tracker.awakeAt(s.ts),
					).engineInput(),
				);
			const newest = evaluateNewest ? replay.pop() : undefined;
			return { since, replay, newest };
		};
		const open = loadOpenFindings(db, run.id);
		seeded = open.filter((f) => f.evidence.seeded === true);
		const owned = open.filter((f) => f.evidence.seeded !== true);
		let base = baseFor(run, Math.min(lateTs, run.rebuildFrom));
		let { since, replay, newest } = replayAfter(base);
		try {
			engine.restore(owned, replay, base);
		} catch (e) {
			if (!base) throw e;
			monitorLine(run.id, {
				source: "worker",
				message: `rule state checkpoint unusable (${e instanceof Error ? e.message : String(e)}); replaying the last 60 min`,
			});
			base = null;
			({ since, replay, newest } = replayAfter(null));
			engine.restore(owned, replay, null);
		}
		const transitions = newest ? engine.onSample(newest) : [];
		// Checkpoints after the base may lack a late sample: drop them and
		// checkpoint the rebuilt state instead.
		run.checkpoints = base
			? run.checkpoints.filter((c) => asOf(c) <= since)
			: [];
		advanceCheckpoints(run, run.newestTs);
		run.rebuildFrom = Number.POSITIVE_INFINITY;
		// Saved after the newest sample's findings, as in applyInOrder: if
		// storing them throws, the saved state still predates the late sample.
		if (newest) {
			for (const f of engine.open()) upsertFinding(db, f);
			emit(transitions, newest.ts);
		}
		saveCheckpoints(run);
	}

	function endRun(run: RunState, ts: number): void {
		closeInProgress(run);
		run.ended = true;
		ended.add(run.id);
		dropCheckpoints(run.id);
		for (const f of seeded.filter((x) => x.appRunId === run.id)) {
			const finding: Finding = { ...f, state: "resolved" };
			upsertFinding(db, finding);
			logTransition({ event: "resolved", finding, context: EMPTY_CONTEXT }, ts);
		}
		seeded = seeded.filter((x) => x.appRunId !== run.id);
		emit(engine.onRunEnd(ts), ts);
	}

	function runFor(runId: string, ts: number): RunState | null {
		if (current?.id === runId) return current.ended ? null : current;
		if (ended.has(runId) || (current && ts <= current.firstTs)) return null;
		if (current && !current.ended) endRun(current, ts);
		current = newRun(runId, ts);
		engine = createRuleEngine({ appRunId: runId });
		return current;
	}

	function rebuild(skipTs: number | null): void {
		bootUnsaved = false;
		current = null;
		seeded = [];
		engine = createRuleEngine({ appRunId: "" });
		const runs = db
			.prepare(
				`SELECT app_run_id AS appRunId,
					COALESCE(MIN(CASE WHEN kind IN (${EVENT_KINDS}) THEN event_ts END), MIN(event_ts)) AS firstTs,
					MAX(CASE WHEN kind = 'app.memory.run-end' THEN event_ts END) AS runEndTs
				FROM observations WHERE kind IN (${KIND_LIST}) AND app_run_id IS NOT NULL
				GROUP BY app_run_id`,
			)
			.all() as {
			appRunId: string;
			firstTs: number;
			runEndTs: number | null;
		}[];
		const ends = runEndsFor(
			runs.map((r) => ({ ...r, hasRunEnd: r.runEndTs !== null })),
		);
		ended = new Set();
		for (const r of runs) {
			if (ends.get(r.appRunId) === "open") {
				current = loadOpenRun(r.appRunId, r.firstTs, skipTs);
				engine = createRuleEngine({ appRunId: r.appRunId });
				restoreEngine(current, skipTs, false, current.unappliedFrom);
				continue;
			}
			ended.add(r.appRunId);
			// A crash is learned from the successor's first observation.
			const endTs =
				r.runEndTs ??
				Math.min(
					...runs.filter((o) => o.firstTs > r.firstTs).map((o) => o.firstTs),
				);
			finalizeEnded(r.appRunId, r.firstTs, endTs);
		}
		dropEndedCheckpoints(current?.id ?? null);
		dirty = bootUnsaved;
		postStatus();
	}

	/** Persists an ended run's unwindowed samples, then resolves its open findings. */
	function finalizeEnded(runId: string, firstTs: number, endTs: number): void {
		const open = loadOpenFindings(db, runId);
		const hasRaw = db
			.prepare(
				"SELECT 1 FROM observations WHERE kind = 'app.memory' AND app_run_id = ? LIMIT 1",
			)
			.get(runId);
		if (hasRaw) closeInProgress(loadRun(runId, firstTs, null));
		for (const f of open) {
			const finding: Finding = { ...f, state: "resolved" };
			upsertFinding(db, finding);
			logTransition(
				{ event: "resolved", finding, context: EMPTY_CONTEXT },
				endTs,
			);
		}
	}

	// ---- sample paths ---------------------------------------------------

	function applyInOrder(run: RunState, s: RawSample): void {
		const { gap, awakeMs } = run.tracker.push({ kind: "sample", ts: s.ts });
		const { window, engineInput } = inputs(run, s, gap, awakeMs);
		addToWindows(run, window);
		run.newestTs = s.ts;
		const transitions = engine.onSample(engineInput());
		for (const f of engine.open()) upsertFinding(db, f);
		emit(transitions, s.ts);
		if (advanceCheckpoints(run, s.ts)) saveCheckpoints(run);
		maybeProbe(run, s);
	}

	function applyLate(run: RunState, s: RawSample): void {
		const input = inputs(run, s, false, run.tracker.awakeAt(s.ts)).window;
		// The marker commits with the window merge: if the rebuild below never
		// runs, the next boot still knows which checkpoints lack this sample.
		const marks =
			s.ts < run.rebuildFrom &&
			(s.ts <= run.durableUpTo || run.checkpoints.some((c) => asOf(c) >= s.ts));
		let changed: AppMemoryWindow | null;
		try {
			changed = db.transaction(() => {
				if (marks) writeRuleState(run, s.ts);
				return mergeLate(run, input);
			})();
		} catch (e) {
			// Nothing committed, so the sample is in no window: the next apply
			// rebuilds from the database, where boot finds it unapplied.
			dirty = true;
			workerLine(run.id, `late sample not merged: ${errorText(e)}`);
			return;
		}
		if (marks) run.rebuildFrom = s.ts;
		if (s.ts >= run.newestTs - RESTORE_MS) {
			restoreEngine(run, null, true, s.ts);
		}
		// Older than the replay: only a trend window it changed can move rule
		// state, so rebuild silently to match what a reboot would compute.
		else if (changed && inTrendHorizon(run, changed)) {
			restoreEngine(run, null, false, s.ts);
		} else if (run.rebuildFrom === s.ts) {
			// No rule state moved, so the checkpoints still hold.
			run.rebuildFrom = Number.POSITIVE_INFINITY;
			saveCheckpoints(run);
		}
	}

	function inTrendHorizon(run: RunState, w: AppMemoryWindow): boolean {
		const newestAwake = run.tracker.awakeAt(run.newestTs);
		return w.awakeEnd > newestAwake - MEMORY_RULES.trendHorizonAwakeMs;
	}

	function maybeProbe(run: RunState, s: RawSample): void {
		if (!MEMORY_RULES.footprintEnabled) return;
		if (
			run.lastProbeTs !== null &&
			s.ts - run.lastProbeTs < MEMORY_RULES.footprintEveryMs
		) {
			return;
		}
		run.lastProbeTs = s.ts;
		const procs = probePids(s.sample);
		void deps
			.runFootprint(procs.map((p) => p.pid))
			.then((outcome) => {
				insertObservation(db, {
					eventId: `memfp_${run.id}_${s.ts}`,
					kind: "app.memory.footprint",
					source: "app",
					origin: "app-managed",
					tsPrecision: "exact",
					eventTs: s.ts,
					parserVersion: 1,
					schemaVersion: 1,
					ingestedAt: deps.now(),
					subjectId: null,
					appRunId: run.id,
					payload: {
						v: 1,
						results: outcome.ok
							? outcome.results.map((r) => {
									const proc = procs.find((p) => p.pid === r.pid);
									return {
										pid: r.pid,
										type: proc?.type ?? "Unknown",
										footprintBytes: r.footprintBytes,
										...(proc && { creationTime: proc.creationTime }),
									};
								})
							: [],
						failed: !outcome.ok,
					},
				});
				if (!outcome.ok && !run.probeFailureLogged) {
					run.probeFailureLogged = true;
					monitorLine(run.id, {
						source: "footprint",
						message: `footprint ${outcome.reason}; GPU/helpers approximate`,
					});
				}
			})
			.catch((e: unknown) => {
				monitorLine(run.id, {
					source: "footprint",
					message: `footprint result not stored: ${e instanceof Error ? e.message : String(e)}`,
				});
			});
	}

	function applyObservation(obs: ObservationInput, wrote: boolean): void {
		const runId = obs.appRunId;
		const ts = obs.eventTs;
		const marker = MARKERS[obs.kind];
		if (
			!wrote ||
			!runId ||
			ts === null ||
			(obs.kind !== "app.memory" && !marker)
		)
			return;
		const run = runFor(runId, ts);
		if (!run) return;
		if (marker) {
			run.tracker.push({ kind: marker, ts });
			if (marker === "suspend") closeInProgress(run);
			if (marker === "run-end") endRun(run, ts);
			return;
		}
		if (run.applied.has(ts)) return;
		const s = { ts, sample: obs.payload as unknown as AppMemory };
		if (ts > run.newestTs) applyInOrder(run, s);
		else applyLate(run, s);
	}

	return {
		boot(): void {
			if (deps.readOnly) return;
			try {
				rebuild(null);
			} catch (e) {
				// The next apply re-runs boot (Plan decision 7).
				dirty = true;
				throw e;
			}
		},
		ingest(obs: ObservationInput): boolean {
			if (deps.readOnly) return false;
			if (obs.kind !== "app.memory" || !obs.appRunId || obs.eventTs === null)
				return true;
			return !isRepresented(db, obs.appRunId, obs.eventTs);
		},
		apply(obs: ObservationInput, wrote: boolean): void {
			if (deps.readOnly) return;
			try {
				// A newly written sample is left out of the rebuild and applied below.
				if (dirty) {
					rebuild(wrote && obs.kind === "app.memory" ? obs.eventTs : null);
				}
				applyObservation(obs, wrote);
			} catch (e) {
				dirty = true;
				throw e;
			}
		},
		/** Thins raw samples, never while a window may exist only in memory. */
		hourly(): void {
			if (deps.readOnly) return;
			if (dirty) {
				try {
					rebuild(null);
				} catch {
					dirty = true;
				}
			}
			if (dirty) {
				workerLine(
					current?.id ?? "",
					"thinning deferred: memory windows not saved",
				);
				return;
			}
			const result = thinMemory(db, deps.now(), carryAt);
			if (result.failed > 0) {
				monitorLine(current?.id ?? "", {
					source: "worker",
					message: `thinning kept ${result.failed} bucket(s) raw after errors`,
				});
			}
		},
		ack(id: string): void {
			if (deps.readOnly) return;
			const ts = deps.now();
			const seed = seeded.find((f) => f.findingId === id);
			const t = seed ? null : engine.acknowledge(id, ts);
			if (seed) {
				if (seed.acknowledgedAt !== null) return;
				seed.acknowledgedAt = ts;
				upsertFinding(db, seed);
				logTransition(
					{
						event: "acknowledged",
						finding: { ...seed },
						context: EMPTY_CONTEXT,
					},
					ts,
				);
			} else if (t) {
				upsertFinding(db, t.finding);
				logTransition(t, ts);
			} else {
				const finding = ackFinding(db, id, ts);
				if (!finding || finding.acknowledgedAt !== ts) return;
				logTransition(
					{ event: "acknowledged", finding, context: EMPTY_CONTEXT },
					ts,
				);
			}
			postStatus();
		},
		monitor(detail: MemoryMonitorDetail): void {
			if (deps.readOnly) return;
			const runId = current?.id ?? "";
			// A failing apply repeats every sample; one line per run and message.
			if (detail.source === "worker") workerLine(runId, detail.message);
			else monitorLine(runId, detail);
		},
		seedFindingForTest(): void {
			if (deps.readOnly) return;
			const ts = deps.now();
			const appRunId = current?.id ?? "e2e-seed";
			const key = {
				rule: "orphan-terminal",
				process: "main",
				subject: "e2e-seed",
			} as const;
			const finding: Finding = {
				findingId: findingId(appRunId, key, ts),
				appRunId,
				...key,
				severity: "critical",
				state: "open",
				firstSeen: ts,
				lastSeen: ts,
				acknowledgedAt: null,
				evidence: { sessionId: key.subject, side: key.process, seeded: true },
			};
			upsertFinding(db, finding);
			seeded.push({ ...finding });
			logTransition({ event: "open", finding, context: EMPTY_CONTEXT }, ts);
			postStatus();
		},
	};
}
