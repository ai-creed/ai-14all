import type Database from "better-sqlite3";
import { listFindings } from "./findings-store.js";
import { footprintCarry, type FootprintProbe } from "./footprint-carry.js";
import {
	MEMORY_KINDS,
	SERIES_KEYS,
	type AppMemory,
	type AppMemoryAgg,
	type AppMemoryFootprint,
	type AppMemoryWindow,
	type SeriesKey,
	type TerminalAgg,
} from "./memory-payloads.js";
import { memoryRewrites } from "./memory-revision.js";
import type { Finding } from "./rule-engine.js";
import { createRunTracker, runEndsFor, type RunEvent } from "./run-tracker.js";
import { seriesValue, terminalObservations } from "./thinning.js";
import { resolveSampleTotals, type SampleTotals } from "./totals.js";
import { eligibleBaselineRuns, typicalAt, type RunWindows } from "./typical.js";

/** Approximate memory of an empty Electron app, drawn as a reference line. */
export const ELECTRON_BASELINE_BYTES = 83 * 2 ** 20;

const HOUR_MS = 3_600_000;

type RunEnd = "quit" | "crashed" | "open";
type ValueLabel = "measured" | "approximate";
type TerminalSide = "renderer" | "main";

export interface MemoryRunSummary {
	appRunId: string;
	launchedAt: number;
	endedAt: number | null;
	end: RunEnd;
	awakeMs: number;
	peakTotal: number;
	findings: { critical: number; warning: number; notice: number };
}

export interface MemoryPoint {
	ts: number;
	/** Awake uptime of the run at `ts` (suspended time excluded). */
	awakeMs: number;
	total: number;
	totalMin?: number;
	totalMax?: number;
	terminalsEst: number;
	notAttributed: number;
	series: Record<SeriesKey, { bytes: number; label: ValueLabel } | null>;
	rendererStale: boolean;
	aggregated: boolean;
}

export interface MemoryTerminalRow {
	sessionId: string;
	side: TerminalSide;
	processSessionId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	provider: string | null;
	state: TerminalAgg["stateLast"];
	/**
	 * Present in the newest sample or bucket of the range (for a renderer
	 * terminal behind a stale report: in the newest one with a renderer list).
	 * Only held rows count toward current totals; the rest are history.
	 */
	held: boolean;
	rows: number;
	estLast: number;
	deltaRun: number;
}

export interface MemorySeries {
	points: MemoryPoint[];
	terminals: MemoryTerminalRow[];
	baselineBytes: number;
	/** Growth from the run's first to its latest point, whatever the range. */
	runGrowth: { terminals: number; notAttributed: number };
}

export interface MemoryTypicalBand {
	hour: number;
	p25: number;
	p75: number;
	runs: number;
}

interface ObservationRow {
	app_run_id: string;
	kind: string;
	event_ts: number;
	payload: string;
}

type Entry =
	| { kind: "raw"; ts: number; sample: AppMemory; totals: SampleTotals }
	| { kind: "agg"; ts: number; agg: AppMemoryAgg };

interface RunScan {
	appRunId: string;
	firstTs: number;
	lastSampleTs: number | null;
	runEndTs: number | null;
	awakeMs: number;
	/** Awake uptime at any ts of the run. */
	awakeAt: (ts: number) => number;
	/** Raw samples and aggregate buckets, sorted by ts. */
	entries: Entry[];
	windows: AppMemoryWindow[];
}

const MARKERS: Record<string, RunEvent["kind"]> = {
	"app.memory.suspend": "suspend",
	"app.memory.resume": "resume",
	"app.memory.run-end": "run-end",
};

function readRows(db: Database.Database, runId: string | null) {
	const kinds = MEMORY_KINDS.map(() => "?").join(",");
	const byRun = runId === null ? "" : "AND app_run_id = ?";
	const params: string[] = [...MEMORY_KINDS];
	if (runId !== null) params.push(runId);
	return db
		.prepare(
			`SELECT app_run_id, kind, event_ts, payload FROM observations
			WHERE kind IN (${kinds}) AND app_run_id IS NOT NULL ${byRun}
			ORDER BY app_run_id, event_ts`,
		)
		.all(...params) as ObservationRow[];
}

// A footprint applies only to samples after it (`probeApplies`), so at an
// equal ts the sample is scanned first.
function rowOrder(a: ObservationRow, b: ObservationRow): number {
	if (a.event_ts !== b.event_ts) return a.event_ts - b.event_ts;
	const fa = a.kind === "app.memory.footprint" ? 1 : 0;
	const fb = b.kind === "app.memory.footprint" ? 1 : 0;
	return fa - fb;
}

function scanRun(appRunId: string, rows: ObservationRow[]): RunScan {
	let probe: FootprintProbe | null = null;
	const events: RunEvent[] = [];
	const entries: Entry[] = [];
	const windows: AppMemoryWindow[] = [];
	let runEndTs: number | null = null;

	for (const row of [...rows].sort(rowOrder)) {
		const ts = row.event_ts;
		const payload: unknown = JSON.parse(row.payload);
		if (row.kind === "app.memory.footprint") {
			const fp = payload as AppMemoryFootprint;
			if (!fp.failed) probe = { ts, results: fp.results };
		} else if (row.kind === "app.memory") {
			const sample = payload as AppMemory;
			const totals = resolveSampleTotals(
				sample,
				footprintCarry(probe, ts, sample.processes),
			);
			entries.push({ kind: "raw", ts, sample, totals });
			events.push({ kind: "sample", ts });
		} else if (row.kind === "app.memory.agg") {
			const agg = payload as AppMemoryAgg;
			entries.push({ kind: "agg", ts, agg });
			for (const sampleTs of agg.sampleTs) {
				events.push({ kind: "sample", ts: sampleTs });
			}
		} else if (row.kind === "app.memory.window") {
			windows.push(payload as AppMemoryWindow);
		} else if (MARKERS[row.kind]) {
			events.push({ kind: MARKERS[row.kind], ts });
			if (row.kind === "app.memory.run-end") runEndTs = ts;
		}
	}

	events.sort((a, b) => a.ts - b.ts);
	const tracker = createRunTracker(appRunId);
	let awakeMs = 0;
	for (const e of events) awakeMs = Math.max(awakeMs, tracker.push(e).awakeMs);
	entries.sort((a, b) => a.ts - b.ts);

	return {
		appRunId,
		firstTs: tracker.firstTs() ?? rows[0]?.event_ts ?? 0,
		lastSampleTs: tracker.lastSampleTs(),
		runEndTs,
		awakeMs,
		awakeAt: tracker.awakeAt,
		entries,
		windows,
	};
}

function scanRuns(db: Database.Database, runId: string | null): RunScan[] {
	const byRun = new Map<string, ObservationRow[]>();
	for (const row of readRows(db, runId)) {
		const rows = byRun.get(row.app_run_id);
		if (rows) rows.push(row);
		else byRun.set(row.app_run_id, [row]);
	}
	return [...byRun].map(([id, rows]) => scanRun(id, rows));
}

function findingCounts(
	db: Database.Database,
): Map<string, MemoryRunSummary["findings"]> {
	const rows = db
		.prepare(
			`SELECT app_run_id, severity, COUNT(*) AS n FROM memory_findings
			GROUP BY app_run_id, severity`,
		)
		.all() as Array<{
		app_run_id: string;
		severity: Finding["severity"];
		n: number;
	}>;
	const out = new Map<string, MemoryRunSummary["findings"]>();
	for (const r of rows) {
		const counts = out.get(r.app_run_id) ?? {
			critical: 0,
			warning: 0,
			notice: 0,
		};
		counts[r.severity] = r.n;
		out.set(r.app_run_id, counts);
	}
	return out;
}

interface RunSummaryScan {
	appRunId: string;
	firstTs: number;
	lastSampleTs: number | null;
	runEndTs: number | null;
	awakeMs: number;
	peakTotal: number;
}

type TypicalWindow = RunWindows["windows"][number];

interface CachedRun {
	/** Row count, ts span and rewrite count of the run's memory rows when this entry was built. */
	key: string;
	summary: RunSummaryScan;
	windows: TypicalWindow[] | null;
}

/**
 * Worker-lifetime cache of per-run summaries, keyed by run and invalidated
 * when the run's memory rows change: count, ts span, or an in-place payload
 * rewrite (`memoryRewrites`). A summary is a pure function of the run's own
 * rows, so an ended run is read once.
 */
const runCache = new WeakMap<Database.Database, Map<string, CachedRun>>();

function readRunKeys(db: Database.Database) {
	const kinds = MEMORY_KINDS.map(() => "?").join(",");
	return db
		.prepare(
			`SELECT app_run_id AS appRunId, COUNT(*) AS n, MIN(event_ts) AS minTs,
				MAX(event_ts) AS maxTs, SUM(kind = 'app.memory') AS raw
			FROM observations WHERE kind IN (${kinds}) AND app_run_id IS NOT NULL
			GROUP BY app_run_id`,
		)
		.all(...MEMORY_KINDS) as Array<{
		appRunId: string;
		n: number;
		minTs: number;
		maxTs: number;
		raw: number;
	}>;
}

/** Markers, raw sample ts and every aggregate's `sampleTs`, without parsing payloads in JS. */
function runEvents(db: Database.Database, runId: string): RunEvent[] {
	const rows = db
		.prepare(
			`SELECT kind, event_ts AS ts FROM observations
			WHERE app_run_id = ? AND kind IN ('app.memory', 'app.memory.suspend',
				'app.memory.resume', 'app.memory.run-end')
			UNION ALL
			SELECT 'app.memory' AS kind, j.value AS ts
			FROM observations o, json_each(o.payload, '$.sampleTs') j
			WHERE o.app_run_id = ? AND o.kind = 'app.memory.agg'
			ORDER BY ts`,
		)
		.all(runId, runId) as Array<{ kind: string; ts: number }>;
	return rows.map((r) => ({ kind: MARKERS[r.kind] ?? "sample", ts: r.ts }));
}

/** Peak total: aggregate maxima in SQL, plus one pass over the (≤ 24 h) raw samples. */
function runPeak(db: Database.Database, runId: string, raw: number): number {
	const agg = db
		.prepare(
			`SELECT MAX(json_extract(payload, '$.totals.total.max')) AS peak
			FROM observations WHERE kind = 'app.memory.agg' AND app_run_id = ?`,
		)
		.get(runId) as { peak: number | null };
	let peak = agg.peak ?? 0;
	if (raw === 0) return peak;
	const rows = db
		.prepare(
			`SELECT kind, event_ts, payload FROM observations
			WHERE app_run_id = ? AND (kind = 'app.memory'
				OR (kind = 'app.memory.footprint' AND json_extract(payload, '$.failed') = 0
					AND event_ts < (SELECT MAX(event_ts) FROM observations
						WHERE kind = 'app.memory' AND app_run_id = ?)))
			ORDER BY event_ts, kind = 'app.memory' DESC`,
		)
		.all(runId, runId) as Array<{
		kind: string;
		event_ts: number;
		payload: string;
	}>;
	let probe: FootprintProbe | null = null;
	for (const row of rows) {
		if (row.kind === "app.memory.footprint") {
			const fp = JSON.parse(row.payload) as AppMemoryFootprint;
			probe = { ts: row.event_ts, results: fp.results };
			continue;
		}
		const sample = JSON.parse(row.payload) as AppMemory;
		const carry = footprintCarry(probe, row.event_ts, sample.processes);
		peak = Math.max(peak, resolveSampleTotals(sample, carry).total);
	}
	return peak;
}

function summarizeRun(
	db: Database.Database,
	appRunId: string,
	minTs: number,
	raw: number,
): RunSummaryScan {
	const tracker = createRunTracker(appRunId);
	let awakeMs = 0;
	let runEndTs: number | null = null;
	for (const e of runEvents(db, appRunId)) {
		awakeMs = Math.max(awakeMs, tracker.push(e).awakeMs);
		if (e.kind === "run-end") runEndTs = e.ts;
	}
	return {
		appRunId,
		firstTs: tracker.firstTs() ?? minTs,
		lastSampleTs: tracker.lastSampleTs(),
		runEndTs,
		awakeMs,
		peakTotal: runPeak(db, appRunId, raw),
	};
}

/** Every run's cached summary entry, refreshed where its rows changed. */
function cachedRuns(db: Database.Database): CachedRun[] {
	let cache = runCache.get(db);
	if (!cache) {
		cache = new Map();
		runCache.set(db, cache);
	}
	const keys = readRunKeys(db);
	const live = new Set<string>();
	const out: CachedRun[] = [];
	for (const k of keys) {
		live.add(k.appRunId);
		const key = `${k.n}:${k.minTs}:${k.maxTs}:${memoryRewrites(db, k.appRunId)}`;
		let entry = cache.get(k.appRunId);
		if (!entry || entry.key !== key) {
			entry = {
				key,
				summary: summarizeRun(db, k.appRunId, k.minTs, k.raw),
				windows: null,
			};
			cache.set(k.appRunId, entry);
		}
		out.push(entry);
	}
	for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
	return out;
}

/** The fields the typical band reads, extracted in SQL. */
function typicalWindows(db: Database.Database, runId: string): TypicalWindow[] {
	return db
		.prepare(
			`SELECT json_extract(payload, '$.awakeStart') AS awakeStart,
				json_extract(payload, '$.sampledMs') AS sampledMs,
				json_extract(payload, '$.ruleTotalMean') AS ruleTotalMean
			FROM observations WHERE kind = 'app.memory.window' AND app_run_id = ?`,
		)
		.all(runId) as TypicalWindow[];
}

function summaryEnds(summaries: RunSummaryScan[]): Map<string, RunEnd> {
	return runEndsFor(
		summaries.map((s) => ({
			appRunId: s.appRunId,
			firstTs: s.firstTs,
			hasRunEnd: s.runEndTs !== null,
		})),
	);
}

/**
 * Every run with stored memory observations, newest launch first. An open
 * run's `awakeMs` ends at its last stored event; `nowMs` is not used.
 */
export function memoryRuns(
	db: Database.Database,
	_nowMs: number,
): MemoryRunSummary[] {
	const summaries = cachedRuns(db).map((c) => c.summary);
	const ends = summaryEnds(summaries);
	const counts = findingCounts(db);
	return summaries
		.map((s): MemoryRunSummary => {
			const end = ends.get(s.appRunId) ?? "open";
			const endedAt =
				end === "quit"
					? s.runEndTs
					: end === "crashed"
						? (s.lastSampleTs ?? s.firstTs)
						: null;
			return {
				appRunId: s.appRunId,
				launchedAt: s.firstTs,
				endedAt,
				end,
				awakeMs: s.awakeMs,
				peakTotal: s.peakTotal,
				findings: counts.get(s.appRunId) ?? {
					critical: 0,
					warning: 0,
					notice: 0,
				},
			};
		})
		.sort((a, b) => b.launchedAt - a.launchedAt);
}

function label(measured: boolean): ValueLabel {
	return measured ? "measured" : "approximate";
}

function rawPoint(
	ts: number,
	awakeMs: number,
	sample: AppMemory,
	t: SampleTotals,
): MemoryPoint {
	const series = Object.fromEntries(
		SERIES_KEYS.map((key) => {
			const v = seriesValue(t, key);
			return [key, v && { bytes: v.value, label: label(v.measured) }];
		}),
	) as MemoryPoint["series"];
	return {
		ts,
		awakeMs,
		total: t.total,
		terminalsEst: t.terminalsEst,
		notAttributed: t.notAttributed,
		series,
		rendererStale: sample.rendererStale,
		aggregated: false,
	};
}

function aggPoint(agg: AppMemoryAgg, awakeMs: number): MemoryPoint {
	const series = Object.fromEntries(
		SERIES_KEYS.map((key) => {
			const s = agg.series[key];
			return [
				key,
				s.count > 0
					? { bytes: Math.round(s.mean), label: label(s.measured) }
					: null,
			];
		}),
	) as MemoryPoint["series"];
	return {
		ts: agg.bucketStart,
		awakeMs,
		total: Math.round(agg.totals.total.mean),
		totalMin: agg.totals.total.min,
		totalMax: agg.totals.total.max,
		terminalsEst: Math.round(agg.totals.terminalsEst.mean),
		notAttributed: Math.round(agg.totals.notAttributed.mean),
		series,
		// Stale only when no sample in the bucket carried a renderer value.
		rendererStale:
			agg.rendererStaleSamples > 0 && agg.series.renderer.count === 0,
		aggregated: true,
	};
}

interface TerminalStat {
	sessionId: string;
	side: TerminalSide;
	firstTs: number;
	estFirst: number;
	lastTs: number;
	estLast: number;
	rows: number;
	state: TerminalAgg["stateLast"];
	processSessionId: string | null;
	workspaceId: string | null;
	worktreeId: string | null;
	provider: string | null;
}

function terminalStats(e: Entry): TerminalStat[] {
	if (e.kind === "raw") {
		return terminalObservations(e.sample).map((o) => ({
			sessionId: o.sessionId,
			side: o.side,
			firstTs: e.ts,
			estFirst: o.est,
			lastTs: e.ts,
			estLast: o.est,
			rows: o.rows,
			state: o.state,
			processSessionId: o.processSessionId,
			workspaceId: o.workspaceId,
			worktreeId: o.worktreeId,
			provider: o.provider,
		}));
	}
	return e.agg.terminals.map((t) => ({
		sessionId: t.sessionId,
		side: t.side,
		firstTs: t.estFirstTs,
		estFirst: t.estFirst,
		lastTs: t.estLastTs,
		estLast: t.estLast,
		rows: t.rowsMax,
		state: t.stateLast,
		processSessionId: t.processSessionId,
		workspaceId: t.workspaceId,
		worktreeId: t.worktreeId,
		provider: t.provider,
	}));
}

/** A stale renderer report carries no renderer terminal list, so absence says nothing. */
function isRendererUnknown(e: Entry): boolean {
	if (e.kind === "raw") return e.sample.rendererStale;
	return e.agg.rendererStaleSamples > 0 && e.agg.series.renderer.count === 0;
}

function terminalRows(
	db: Database.Database,
	scan: RunScan,
	inRange: (e: Entry) => boolean,
): MemoryTerminalRow[] {
	const key = (side: string, sessionId: string) => `${side}\u0000${sessionId}`;
	const orphans = new Set(
		listFindings(db, scan.appRunId)
			.filter((f) => f.state === "open" && f.rule === "orphan-terminal")
			.map((f) => key(f.process ?? "", f.subject ?? "")),
	);
	const ranged = scan.entries.filter(inRange);
	const keysOf = (e: Entry | undefined, side: TerminalSide) =>
		e
			? terminalStats(e)
					.filter((t) => t.side === side)
					.map((t) => key(t.side, t.sessionId))
			: [];
	// A stale renderer report says nothing about renderer terminals: keep the
	// presence the newest renderer list observed.
	const present = new Set([
		...keysOf(ranged.at(-1), "main"),
		...keysOf(
			[...ranged].reverse().find((e) => !isRendererUnknown(e)),
			"renderer",
		),
	]);
	const earliest = new Map<string, TerminalStat>();
	const latest = new Map<string, TerminalStat>();
	for (const e of scan.entries) {
		for (const t of terminalStats(e)) {
			const k = key(t.side, t.sessionId);
			const first = earliest.get(k);
			if (!first || t.firstTs < first.firstTs) earliest.set(k, t);
			if (!inRange(e)) continue;
			const last = latest.get(k);
			if (!last || t.lastTs >= last.lastTs) latest.set(k, t);
		}
	}
	return [...latest]
		.map(
			([k, t]): MemoryTerminalRow => ({
				sessionId: t.sessionId,
				side: t.side,
				processSessionId: t.processSessionId,
				workspaceId: t.workspaceId,
				worktreeId: t.worktreeId,
				provider: t.provider,
				// Orphan only when an open finding confirms it; the sampled state is a single-sample signal.
				// A terminal missing from the newest sample or bucket has been closed.
				state: orphans.has(k)
					? "orphan"
					: t.state === "orphan" || !present.has(k)
						? "exited"
						: t.state,
				held: present.has(k),
				rows: t.rows,
				estLast: t.estLast,
				deltaRun: t.estLast - (earliest.get(k)?.estFirst ?? t.estLast),
			}),
		)
		.sort(
			(a, b) =>
				b.estLast - a.estLast ||
				a.sessionId.localeCompare(b.sessionId) ||
				a.side.localeCompare(b.side),
		);
}

/** Where short ranges end: an open run at `nowMs`, an ended run at its last event. */
function rangeAnchor(
	db: Database.Database,
	scan: RunScan,
	nowMs: number,
): number {
	const ends = summaryEnds(cachedRuns(db).map((c) => c.summary));
	if ((ends.get(scan.appRunId) ?? "open") === "open") return nowMs;
	return Math.max(scan.lastSampleTs ?? scan.firstTs, scan.runEndTs ?? 0);
}

/** Chart points and terminal rows for one run: raw samples where present, aggregates otherwise. */
export function memorySeries(
	db: Database.Database,
	runId: string,
	range: "1h" | "24h" | "run",
	nowMs: number,
): MemorySeries {
	const [scan] = scanRuns(db, runId);
	if (!scan) {
		return {
			points: [],
			terminals: [],
			baselineBytes: ELECTRON_BASELINE_BYTES,
			runGrowth: { terminals: 0, notAttributed: 0 },
		};
	}
	const anchor = rangeAnchor(db, scan, nowMs);
	const from =
		range === "run" ? -Infinity : anchor - (range === "1h" ? 1 : 24) * HOUR_MS;
	const inRange = (e: Entry) =>
		range === "run" || (e.ts >= from && e.ts <= anchor);
	const toPoint = (e: Entry) =>
		e.kind === "raw"
			? rawPoint(e.ts, scan.awakeAt(e.ts), e.sample, e.totals)
			: aggPoint(e.agg, scan.awakeAt(e.ts));
	const points = scan.entries.filter(inRange).map(toPoint);
	const runFirst = scan.entries[0] && endpoint(scan.entries[0], "first");
	const runLast = scan.entries.at(-1) && endpoint(scan.entries.at(-1)!, "last");
	return {
		points,
		terminals: terminalRows(db, scan, inRange),
		baselineBytes: ELECTRON_BASELINE_BYTES,
		runGrowth: {
			terminals: (runLast?.terminalsEst ?? 0) - (runFirst?.terminalsEst ?? 0),
			notAttributed:
				(runLast?.notAttributed ?? 0) - (runFirst?.notAttributed ?? 0),
		},
	};
}

/** An entry's first or last sample totals; an aggregate's mean would drift on thinning. */
function endpoint(
	e: Entry,
	end: "first" | "last",
): { terminalsEst: number; notAttributed: number } {
	if (e.kind === "raw") return e.totals;
	return {
		terminalsEst: e.agg.totals.terminalsEst[end],
		notAttributed: e.agg.totals.notAttributed[end],
	};
}

export function memoryFindings(
	db: Database.Database,
	runId: string,
): Finding[] {
	return listFindings(db, runId);
}

/** The p25-p75 band of earlier completed runs per awake-uptime hour. */
export function memoryTypical(
	db: Database.Database,
	currentRunId: string,
	hours: number[],
): Array<MemoryTypicalBand | null> {
	const entries = cachedRuns(db);
	const ends = summaryEnds(entries.map((c) => c.summary));
	const runs: RunWindows[] = [];
	for (const c of entries) {
		const { appRunId, firstTs, awakeMs } = c.summary;
		const end = ends.get(appRunId) ?? "open";
		// Open and current runs never join the baseline: skip their windows.
		if (end !== "open" && appRunId !== currentRunId) {
			c.windows ??= typicalWindows(db, appRunId);
		}
		runs.push({
			appRunId,
			firstTs,
			end,
			awakeUptimeMs: awakeMs,
			windows: c.windows ?? [],
		});
	}
	const baseline = eligibleBaselineRuns(runs, currentRunId);
	return hours.map((hour) => {
		const band = typicalAt(baseline, hour);
		return band && { hour, ...band };
	});
}
