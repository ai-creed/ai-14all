import type Database from "better-sqlite3";
import { insertObservation } from "../store/observations.js";
import {
	AppMemoryAggPayload,
	AppMemoryPayload,
	SERIES_KEYS,
	type AppMemory,
	type AppMemoryAgg,
	type SeriesKey,
	type Stat,
	type TerminalAgg,
} from "./memory-payloads.js";
import { noteMemoryRewrite } from "./memory-revision.js";
import { MEMORY_RULES } from "./memory-rules.js";
import {
	estimateBytes,
	resolveSampleTotals,
	type FootprintCarry,
	type SampleTotals,
} from "./totals.js";

const BUCKET_MS = MEMORY_RULES.aggBucketMs;

export interface ThinResult {
	created: number;
	merged: number;
	droppedRepresented: number;
	/** Buckets left as raw rows because thinning them threw. */
	failed: number;
}

interface RawRow {
	event_id: string;
	event_ts: number;
	app_run_id: string;
	payload: string;
}

function bucketStartOf(ts: number): number {
	return Math.floor(ts / BUCKET_MS) * BUCKET_MS;
}

function aggEventId(appRunId: string, bucketStart: number): string {
	return `memagg_${appRunId}_${bucketStart}`;
}

function zeroStat(): Stat {
	return { first: 0, firstTs: 0, last: 0, lastTs: 0, min: 0, mean: 0, max: 0 };
}

// `count` is the number of values already folded into `stat`; a stat with
// count 0 holds zeros and is replaced outright.
function mergeStat(stat: Stat, count: number, value: number, ts: number): Stat {
	if (count === 0) {
		return {
			first: value,
			firstTs: ts,
			last: value,
			lastTs: ts,
			min: value,
			mean: value,
			max: value,
		};
	}
	const earlier = ts < stat.firstTs;
	const later = ts > stat.lastTs;
	return {
		first: earlier ? value : stat.first,
		firstTs: earlier ? ts : stat.firstTs,
		last: later ? value : stat.last,
		lastTs: later ? ts : stat.lastTs,
		min: Math.min(stat.min, value),
		mean: (stat.mean * count + value) / (count + 1),
		max: Math.max(stat.max, value),
	};
}

export function seriesValue(
	totals: SampleTotals,
	key: SeriesKey,
): { value: number; measured: boolean } | null {
	switch (key) {
		case "main":
			return { value: totals.main, measured: true };
		case "renderer":
			return totals.renderer === null
				? null
				: { value: totals.renderer, measured: true };
		case "insightsWindow":
			return totals.insightsWindow === null
				? null
				: { value: totals.insightsWindow, measured: true };
		case "gpu":
			return totals.gpu
				? { value: totals.gpu.bytes, measured: totals.gpu.measured }
				: null;
		case "helpers":
			return {
				value: totals.helpers.bytes,
				measured: totals.helpers.measured,
			};
		case "mainHeap":
			return { value: totals.mainHeap, measured: true };
		case "rendererHeap":
			return totals.rendererHeap === null
				? null
				: { value: totals.rendererHeap, measured: true };
	}
}

export interface TerminalObservation {
	sessionId: string;
	side: "main" | "renderer";
	est: number;
	rows: number;
	cols: number;
	state: TerminalAgg["stateLast"];
	processSessionId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	provider: string | null;
}

export function terminalObservations(sample: AppMemory): TerminalObservation[] {
	const out: TerminalObservation[] = sample.mainMirrors.map((m) => ({
		sessionId: m.sessionId,
		side: "main",
		est: estimateBytes(m.rowsHeld, m.cols),
		rows: m.rowsHeld,
		cols: m.cols,
		state: m.live ? "live" : m.adopted ? "exited" : "orphan",
		processSessionId: null,
		workspaceId: null,
		worktreeId: null,
		provider: null,
	}));
	const entries = sample.rendererStale
		? []
		: (sample.mainWindow?.entries ?? []);
	for (const e of entries) {
		out.push({
			sessionId: e.sessionId,
			side: "renderer",
			est: estimateBytes(e.rowsHeld, e.cols),
			rows: e.rowsHeld,
			cols: e.cols,
			state: e.removed ? "orphan" : "live",
			processSessionId: e.processSessionId,
			workspaceId: e.workspaceId,
			worktreeId: e.worktreeId,
			provider: e.provider,
		});
	}
	return out;
}

function mergeTerminal(
	prev: TerminalAgg | undefined,
	obs: TerminalObservation,
	ts: number,
): TerminalAgg {
	if (!prev) {
		return {
			sessionId: obs.sessionId,
			side: obs.side,
			estFirst: obs.est,
			estFirstTs: ts,
			estLast: obs.est,
			estLastTs: ts,
			estMin: obs.est,
			estMean: obs.est,
			estMax: obs.est,
			rowsMax: obs.rows,
			colsLast: obs.cols,
			stateLast: obs.state,
			processSessionId: obs.processSessionId,
			workspaceId: obs.workspaceId,
			worktreeId: obs.worktreeId,
			provider: obs.provider,
			samples: 1,
		};
	}
	const earlier = ts < prev.estFirstTs;
	const later = ts > prev.estLastTs;
	return {
		...prev,
		estFirst: earlier ? obs.est : prev.estFirst,
		estFirstTs: earlier ? ts : prev.estFirstTs,
		estLast: later ? obs.est : prev.estLast,
		estLastTs: later ? ts : prev.estLastTs,
		estMin: Math.min(prev.estMin, obs.est),
		estMean: (prev.estMean * prev.samples + obs.est) / (prev.samples + 1),
		estMax: Math.max(prev.estMax, obs.est),
		rowsMax: Math.max(prev.rowsMax, obs.rows),
		colsLast: later ? obs.cols : prev.colsLast,
		stateLast: later ? obs.state : prev.stateLast,
		processSessionId: later ? obs.processSessionId : prev.processSessionId,
		workspaceId: later ? obs.workspaceId : prev.workspaceId,
		worktreeId: later ? obs.worktreeId : prev.worktreeId,
		provider: later ? obs.provider : prev.provider,
		samples: prev.samples + 1,
	};
}

/**
 * An aggregate holding no samples. A series that never receives a value keeps
 * `count: 0` with zero stats and `measured: true`.
 */
function emptyAggregate(bucketStart: number): AppMemoryAgg {
	const series = Object.fromEntries(
		SERIES_KEYS.map((k) => [k, { ...zeroStat(), count: 0, measured: true }]),
	) as AppMemoryAgg["series"];
	return {
		v: 1,
		bucketStart,
		bucketMs: BUCKET_MS,
		samples: 0,
		sampleTs: [],
		series,
		totals: {
			total: zeroStat(),
			terminalsEst: zeroStat(),
			notAttributed: zeroStat(),
		},
		terminals: [],
		rendererStaleSamples: 0,
	};
}

/** Folds one distinct sample into `agg`. Order-independent: `ts` may precede samples already merged. */
export function mergeIntoAggregate(
	agg: AppMemoryAgg,
	sample: AppMemory,
	ts: number,
	carry: FootprintCarry,
): AppMemoryAgg {
	const totals = resolveSampleTotals(sample, carry);
	const n = agg.samples;

	const series = { ...agg.series };
	for (const key of SERIES_KEYS) {
		const v = seriesValue(totals, key);
		if (!v) continue;
		const prev = series[key];
		series[key] = {
			...mergeStat(prev, prev.count, v.value, ts),
			count: prev.count + 1,
			measured: prev.measured && v.measured,
		};
	}

	const terminals = [...agg.terminals];
	for (const obs of terminalObservations(sample)) {
		const i = terminals.findIndex(
			(t) => t.sessionId === obs.sessionId && t.side === obs.side,
		);
		if (i === -1) terminals.push(mergeTerminal(undefined, obs, ts));
		else terminals[i] = mergeTerminal(terminals[i], obs, ts);
	}

	return {
		...agg,
		samples: n + 1,
		sampleTs: [...agg.sampleTs, ts].sort((a, b) => a - b),
		series,
		totals: {
			total: mergeStat(agg.totals.total, n, totals.total, ts),
			terminalsEst: mergeStat(
				agg.totals.terminalsEst,
				n,
				totals.terminalsEst,
				ts,
			),
			notAttributed: mergeStat(
				agg.totals.notAttributed,
				n,
				totals.notAttributed,
				ts,
			),
		},
		terminals,
		rendererStaleSamples:
			agg.rendererStaleSamples + (sample.rendererStale ? 1 : 0),
	};
}

function readAggregate(
	db: Database.Database,
	appRunId: string,
	bucketStart: number,
): AppMemoryAgg | null {
	const row = db
		.prepare(
			"SELECT payload FROM observations WHERE event_id = ? AND kind = 'app.memory.agg'",
		)
		.get(aggEventId(appRunId, bucketStart)) as { payload: string } | undefined;
	return row ? AppMemoryAggPayload.parse(JSON.parse(row.payload)) : null;
}

/** True when `ts` is already in its bucket aggregate's `sampleTs`. */
export function isRepresented(
	db: Database.Database,
	appRunId: string,
	ts: number,
): boolean {
	const agg = readAggregate(db, appRunId, bucketStartOf(ts));
	return agg !== null && agg.sampleTs.includes(ts);
}

/**
 * Replaces raw `app.memory` samples in 30-minute buckets wholly older than the
 * raw retention cutoff with one `app.memory.agg` per run and bucket. Each
 * bucket's aggregate write and raw delete share one transaction; a bucket
 * that fails is counted in `failed` and left raw.
 */
export function thinMemory(
	db: Database.Database,
	nowMs: number,
	carryFor: (
		appRunId: string,
		ts: number,
		processes: AppMemory["processes"],
	) => FootprintCarry,
): ThinResult {
	const eligibleEnd = bucketStartOf(nowMs - MEMORY_RULES.rawRetentionMs);
	const rows = db
		.prepare(
			`SELECT event_id, event_ts, app_run_id, payload FROM observations
			WHERE kind = 'app.memory' AND app_run_id IS NOT NULL AND event_ts < ?
			ORDER BY app_run_id, event_ts`,
		)
		.all(eligibleEnd) as RawRow[];

	const groups = new Map<string, RawRow[]>();
	for (const row of rows) {
		const key = `${row.app_run_id}\u0000${bucketStartOf(row.event_ts)}`;
		const group = groups.get(key);
		if (group) group.push(row);
		else groups.set(key, [row]);
	}

	const result: ThinResult = {
		created: 0,
		merged: 0,
		droppedRepresented: 0,
		failed: 0,
	};
	const del = db.prepare("DELETE FROM observations WHERE event_id = ?");
	const update = db.prepare(
		"UPDATE observations SET payload = ? WHERE event_id = ?",
	);

	const thinGroup = db.transaction((group: RawRow[]) => {
		const appRunId = group[0].app_run_id;
		const bucketStart = bucketStartOf(group[0].event_ts);
		const eventId = aggEventId(appRunId, bucketStart);
		const existing = readAggregate(db, appRunId, bucketStart);
		let agg = existing ?? emptyAggregate(bucketStart);
		let merged = 0;
		let dropped = 0;
		for (const row of group) {
			if (existing && agg.sampleTs.includes(row.event_ts)) {
				dropped += 1;
				continue;
			}
			const sample = AppMemoryPayload.parse(JSON.parse(row.payload));
			agg = mergeIntoAggregate(
				agg,
				sample,
				row.event_ts,
				carryFor(appRunId, row.event_ts, sample.processes),
			);
			merged += 1;
		}
		if (!existing) {
			const wrote = insertObservation(db, {
				eventId,
				kind: "app.memory.agg",
				source: "app",
				origin: "app-managed",
				tsPrecision: "derived",
				eventTs: bucketStart,
				parserVersion: 1,
				schemaVersion: 1,
				ingestedAt: nowMs,
				subjectId: null,
				appRunId,
				payload: agg,
			});
			if (!wrote) throw new Error(`insights: ${eventId} already taken`);
		} else if (merged > 0) {
			update.run(JSON.stringify(AppMemoryAggPayload.parse(agg)), eventId);
			noteMemoryRewrite(db, appRunId);
		}
		for (const row of group) del.run(row.event_id);
		return {
			created: existing ? 0 : 1,
			merged: existing ? merged : 0,
			dropped,
		};
	});

	// A bucket that cannot be thinned keeps its raw rows (the transaction rolls
	// back) and must not block later buckets.
	for (const group of groups.values()) {
		let r: ReturnType<typeof thinGroup>;
		try {
			r = thinGroup(group);
		} catch {
			result.failed += 1;
			continue;
		}
		result.created += r.created;
		result.merged += r.merged;
		result.droppedRepresented += r.dropped;
	}
	return result;
}
