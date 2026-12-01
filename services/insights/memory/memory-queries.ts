import type Database from "better-sqlite3";
import { listFindings } from "./findings-store.js";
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
import type { Finding } from "./rule-engine.js";
import { createRunTracker, runEndsFor, type RunEvent } from "./run-tracker.js";
import { seriesValue, terminalObservations } from "./thinning.js";
import {
	resolveSampleTotals,
	type FootprintCarry,
	type SampleTotals,
} from "./totals.js";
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
	rows: number;
	estLast: number;
	deltaRun: number;
}

export interface MemorySeries {
	points: MemoryPoint[];
	terminals: MemoryTerminalRow[];
	baselineBytes: number;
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

// A footprint stored at the same ts as a sample applies to that sample.
function rowOrder(a: ObservationRow, b: ObservationRow): number {
	if (a.event_ts !== b.event_ts) return a.event_ts - b.event_ts;
	const fa = a.kind === "app.memory.footprint" ? 0 : 1;
	const fb = b.kind === "app.memory.footprint" ? 0 : 1;
	return fa - fb;
}

function scanRun(appRunId: string, rows: ObservationRow[]): RunScan {
	const carry: FootprintCarry = new Map();
	const events: RunEvent[] = [];
	const entries: Entry[] = [];
	const windows: AppMemoryWindow[] = [];
	let runEndTs: number | null = null;

	for (const row of [...rows].sort(rowOrder)) {
		const ts = row.event_ts;
		const payload: unknown = JSON.parse(row.payload);
		if (row.kind === "app.memory.footprint") {
			const fp = payload as AppMemoryFootprint;
			if (fp.failed) continue;
			for (const r of fp.results) {
				carry.set(r.pid, { bytes: r.footprintBytes, measuredAt: ts });
			}
		} else if (row.kind === "app.memory") {
			const sample = payload as AppMemory;
			const totals = resolveSampleTotals(sample, carry);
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

function runEnds(scans: RunScan[]): Map<string, RunEnd> {
	return runEndsFor(
		scans.map((s) => ({
			appRunId: s.appRunId,
			firstTs: s.firstTs,
			hasRunEnd: s.runEndTs !== null,
		})),
	);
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

/**
 * Every run with stored memory observations, newest launch first. An open
 * run's `awakeMs` ends at its last stored event; `nowMs` is not used.
 */
export function memoryRuns(
	db: Database.Database,
	_nowMs: number,
): MemoryRunSummary[] {
	const scans = scanRuns(db, null);
	const ends = runEnds(scans);
	const counts = findingCounts(db);
	return scans
		.map((s): MemoryRunSummary => {
			const end = ends.get(s.appRunId) ?? "open";
			const endedAt =
				end === "quit"
					? s.runEndTs
					: end === "crashed"
						? (s.lastSampleTs ?? s.firstTs)
						: null;
			let peakTotal = 0;
			for (const e of s.entries) {
				const total =
					e.kind === "raw" ? e.totals.total : e.agg.totals.total.max;
				peakTotal = Math.max(peakTotal, total);
			}
			return {
				appRunId: s.appRunId,
				launchedAt: s.firstTs,
				endedAt,
				end,
				awakeMs: s.awakeMs,
				peakTotal,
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

function rawPoint(ts: number, sample: AppMemory, t: SampleTotals): MemoryPoint {
	const series = Object.fromEntries(
		SERIES_KEYS.map((key) => {
			const v = seriesValue(t, key);
			return [key, v && { bytes: v.value, label: label(v.measured) }];
		}),
	) as MemoryPoint["series"];
	return {
		ts,
		total: t.total,
		terminalsEst: t.terminalsEst,
		notAttributed: t.notAttributed,
		series,
		rendererStale: sample.rendererStale,
		aggregated: false,
	};
}

function aggPoint(agg: AppMemoryAgg): MemoryPoint {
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
	const newest = scan.entries.filter(inRange).at(-1);
	const present = new Set(
		newest ? terminalStats(newest).map((t) => key(t.side, t.sessionId)) : [],
	);
	const rendererUnknown = newest ? isRendererUnknown(newest) : false;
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
					: t.state === "orphan" ||
						  (!present.has(k) && !(t.side === "renderer" && rendererUnknown))
						? "exited"
						: t.state,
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
		};
	}
	const from =
		range === "run" ? -Infinity : nowMs - (range === "1h" ? 1 : 24) * HOUR_MS;
	const inRange = (e: Entry) =>
		range === "run" || (e.ts >= from && e.ts <= nowMs);
	const points = scan.entries
		.filter(inRange)
		.map((e) =>
			e.kind === "raw" ? rawPoint(e.ts, e.sample, e.totals) : aggPoint(e.agg),
		);
	return {
		points,
		terminals: terminalRows(db, scan, inRange),
		baselineBytes: ELECTRON_BASELINE_BYTES,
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
	const scans = scanRuns(db, null);
	const ends = runEnds(scans);
	const runs: RunWindows[] = scans.map((s) => ({
		appRunId: s.appRunId,
		firstTs: s.firstTs,
		end: ends.get(s.appRunId) ?? "open",
		awakeUptimeMs: s.awakeMs,
		windows: s.windows,
	}));
	const baseline = eligibleBaselineRuns(runs, currentRunId);
	return hours.map((hour) => {
		const band = typicalAt(baseline, hour);
		return band && { hour, ...band };
	});
}
