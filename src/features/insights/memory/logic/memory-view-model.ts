import type {
	InsightsMemoryFinding,
	InsightsMemoryPoint,
	InsightsMemoryTerminalRow,
} from "../../../../../shared/contracts/commands.js";
import type { WorkspaceIndex } from "../../workspaceRows.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** "512 MB" / "1.50 GB" — mirrors the approved prototype's fmtMB. */
export function formatBytes(bytes: number): string {
	return bytes >= GB
		? (bytes / GB).toFixed(2) + " GB"
		: Math.round(bytes / MB) + " MB";
}

export type ValueQuality = "measured" | "approximate";

/**
 * A point's `total` sums every process series, so it is only "measured" when
 * each of them is; an approximate GPU/helper value (before `footprint` runs)
 * makes the total approximate too.
 */
export function pointQuality(point: InsightsMemoryPoint): ValueQuality {
	return Object.values(point.series).some((s) => s?.label === "approximate")
		? "approximate"
		: "measured";
}

/** Approximate when any point is. */
export function seriesQuality(points: InsightsMemoryPoint[]): ValueQuality {
	return points.some((p) => pointQuality(p) === "approximate")
		? "approximate"
		: "measured";
}

export type MemoryTypicalEntry = {
	hour: number;
	p25: number;
	p75: number;
	runs: number;
} | null;

export interface MemoryTiles {
	nowBytes: number;
	typical: { p25: number; p75: number } | null;
	terminals: { bytes: number; count: number; share: number };
	growth: { terminals: number; notAttributed: number };
	findings: { critical: number; warning: number; notice: number };
}

/**
 * `typical` is the per-hour list the data hook fetches (hours 0..current);
 * the entry whose hour equals floor(awakeMs / 1h) is the band for the current
 * uptime (null when that bucket has no band). `terminalCount` is the number of
 * terminals held, from the terminal table. `runGrowth` is the whole run's
 * first-to-latest growth from the series read: the points may be a range slice.
 */
export function buildMemoryTiles(
	points: InsightsMemoryPoint[],
	findings: InsightsMemoryFinding[],
	typical: MemoryTypicalEntry[],
	terminalCount = 0,
	awakeMs = 0,
	runGrowth: MemoryTiles["growth"] = { terminals: 0, notAttributed: 0 },
): MemoryTiles {
	const last = points[points.length - 1];
	const hour = Math.floor(awakeMs / 3_600_000);
	const band = typical.find((entry) => entry?.hour === hour) ?? null;
	const open = findings.filter((f) => f.state === "open");
	return {
		nowBytes: last?.total ?? 0,
		typical: band ? { p25: band.p25, p75: band.p75 } : null,
		terminals: {
			bytes: last?.terminalsEst ?? 0,
			count: terminalCount,
			share: last && last.total > 0 ? last.terminalsEst / last.total : 0,
		},
		growth: runGrowth,
		findings: {
			critical: open.filter((f) => f.severity === "critical").length,
			warning: open.filter((f) => f.severity === "warning").length,
			notice: open.filter((f) => f.severity === "notice").length,
		},
	};
}

export interface TerminalTableRow {
	key: string;
	label: string;
	kind: string;
	workspace: string;
	state: InsightsMemoryTerminalRow["state"] | null;
	/** Some side is still held; false for released history and summary rows. */
	held: boolean;
	/** Rows, side estimates and `total` count held sides only. */
	rows: number;
	rendererEst: number | null;
	mainEst: number | null;
	/** Last estimate of each side no longer held: history, outside `total` and `share`. */
	releasedEst: { renderer: number | null; main: number | null };
	total: number;
	share: number | null;
	/** Held sides' change this run; null when the row holds nothing. */
	deltaRun: number | null;
}

const STATE_RANK = { orphan: 2, live: 1, exited: 0 } as const;

export function buildTerminalTable(
	rows: InsightsMemoryTerminalRow[],
	labels: Record<string, string>,
	workspaces: WorkspaceIndex,
	notAttributed: number,
): TerminalTableRow[] {
	const titles = new Map(workspaces.map((w) => [w.workspaceId, w.title]));
	const merged = new Map<string, TerminalTableRow>();
	const identity = (r: InsightsMemoryTerminalRow) => ({
		kind: r.provider,
		label: r.processSessionId ? labels[r.processSessionId] : undefined,
		workspace: r.workspaceId ? titles.get(r.workspaceId) : undefined,
	});
	for (const r of rows) {
		let row = merged.get(r.sessionId);
		if (!row) {
			const kind = r.provider ?? "shell";
			row = {
				key: r.sessionId,
				label: (r.processSessionId && labels[r.processSessionId]) || kind,
				kind,
				workspace: (r.workspaceId && titles.get(r.workspaceId)) || "—",
				state: r.state,
				held: false,
				rows: 0,
				rendererEst: null,
				mainEst: null,
				releasedEst: { renderer: null, main: null },
				total: 0,
				share: null,
				deltaRun: null,
			};
			merged.set(r.sessionId, row);
		}
		const id = identity(r);
		if (id.kind && row.kind === "shell") row.kind = id.kind;
		if (id.workspace && row.workspace === "—") row.workspace = id.workspace;
		if (id.label) row.label = id.label;
		else if (row.label === "shell" && id.kind) row.label = id.kind;
		if (r.held) {
			row.held = true;
			if (r.side === "renderer") row.rendererEst = r.estLast;
			else row.mainEst = r.estLast;
			row.total += r.estLast;
			row.rows = Math.max(row.rows, r.rows);
			row.deltaRun = (row.deltaRun ?? 0) + r.deltaRun;
		} else {
			row.releasedEst[r.side] = r.estLast;
		}
		if (row.state && STATE_RANK[r.state] > STATE_RANK[row.state]) {
			row.state = r.state;
		}
	}
	const terminals = [...merged.values()];
	const held = rows.filter((r) => r.held);
	const sumHeld = (pick: (r: InsightsMemoryTerminalRow) => number) =>
		held.reduce((acc, r) => acc + pick(r), 0);
	const total = sumHeld((r) => r.estLast);
	for (const t of terminals) {
		if (t.held) t.share = total > 0 ? t.total / total : 0;
	}
	return [
		...terminals,
		{
			key: "not-attributed",
			label: "not attributed",
			kind: "—",
			workspace: "—",
			state: null,
			rows: 0,
			rendererEst: null,
			mainEst: null,
			releasedEst: { renderer: null, main: null },
			held: false,
			total: notAttributed,
			share: null,
			deltaRun: 0,
		},
		{
			key: "all-terminals",
			label: "all terminals",
			kind: "—",
			workspace: "—",
			state: null,
			held: false,
			rows: terminals.reduce((acc, t) => acc + t.rows, 0),
			rendererEst: sumHeld((r) => (r.side === "renderer" ? r.estLast : 0)),
			mainEst: sumHeld((r) => (r.side === "main" ? r.estLast : 0)),
			releasedEst: { renderer: null, main: null },
			total,
			share: null,
			deltaRun: sumHeld((r) => r.deltaRun),
		},
	];
}
