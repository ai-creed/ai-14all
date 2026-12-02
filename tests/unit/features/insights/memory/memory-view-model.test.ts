import { describe, expect, it } from "vitest";
import {
	buildMemoryTiles,
	buildTerminalTable,
	formatBytes,
	type MemoryTypicalEntry,
} from "../../../../../src/features/insights/memory/logic/memory-view-model.js";
import type {
	InsightsMemoryFinding,
	InsightsMemoryPoint,
	InsightsMemoryTerminalRow,
} from "../../../../../shared/contracts/commands.js";

const MB = 1024 * 1024;

function point(
	ts: number,
	total: number,
	terminalsEst: number,
	notAttributed: number,
): InsightsMemoryPoint {
	return {
		ts,
		awakeMs: ts,
		total,
		terminalsEst,
		notAttributed,
		series: {} as InsightsMemoryPoint["series"],
		rendererStale: false,
		aggregated: false,
	};
}

function finding(
	severity: InsightsMemoryFinding["severity"],
	state: InsightsMemoryFinding["state"] = "open",
): InsightsMemoryFinding {
	return {
		findingId: `f-${severity}-${state}`,
		appRunId: "r1",
		rule: "heap-trend",
		process: null,
		subject: null,
		severity,
		state,
		firstSeen: 0,
		lastSeen: 0,
		acknowledgedAt: null,
		evidence: {},
	};
}

function row(
	over: Partial<InsightsMemoryTerminalRow>,
): InsightsMemoryTerminalRow {
	return {
		sessionId: "s1",
		side: "renderer",
		processSessionId: "p1",
		workspaceId: "w1",
		worktreeId: "t1",
		provider: null,
		state: "live",
		held: true,
		rows: 100,
		estLast: 10 * MB,
		deltaRun: 0,
		...over,
	};
}

const workspaces = [
	{
		workspaceId: "w1",
		title: "alpha",
		repoId: null,
		rootPath: "/a",
		worktreeCount: 1,
	},
];

describe("formatBytes", () => {
	it("formats MB and GB", () => {
		expect(formatBytes(512 * MB)).toBe("512 MB");
		expect(formatBytes(1.5 * 1024 * MB)).toBe("1.50 GB");
		expect(formatBytes(0)).toBe("0 MB");
	});
});

describe("buildMemoryTiles", () => {
	const points = [
		point(1, 1000 * MB, 100 * MB, 900 * MB),
		point(2, 1600 * MB, 300 * MB, 1300 * MB),
	];

	it("derives now, share, growth and findings", () => {
		const tiles = buildMemoryTiles(
			points,
			[
				finding("critical"),
				finding("warning"),
				finding("warning"),
				finding("notice"),
				finding("warning", "resolved"),
			],
			[null, { hour: 1, p25: 1, p75: 2, runs: 4 }],
			0,
			1.5 * 3_600_000,
			{ terminals: 200 * MB, notAttributed: 400 * MB },
		);
		expect(tiles.nowBytes).toBe(1600 * MB);
		expect(tiles.typical).toEqual({ p25: 1, p75: 2 });
		expect(tiles.terminals).toEqual({
			bytes: 300 * MB,
			count: 0,
			share: 300 / 1600,
		});
		expect(tiles.growth).toEqual({
			terminals: 200 * MB,
			notAttributed: 400 * MB,
		});
		expect(tiles.findings).toEqual({ critical: 1, warning: 2, notice: 1 });
	});

	it("takes growth from the run, not from the ranged points", () => {
		// The points are a 1h slice; the run grew 400 MB / 50 MB overall.
		const runGrowth = { terminals: 400 * MB, notAttributed: 50 * MB };
		const tiles = buildMemoryTiles(points, [], [], 0, 0, runGrowth);
		expect(tiles.growth).toEqual(runGrowth);
	});

	it("selects the band for the floor awake hour only", () => {
		const typical: MemoryTypicalEntry[] = [
			{ hour: 0, p25: 5, p75: 6, runs: 3 },
			{ hour: 1, p25: 1, p75: 2, runs: 4 },
			{ hour: 2, p25: 9, p75: 9, runs: 4 },
		];
		const at = (ms: number, list = typical) =>
			buildMemoryTiles(points, [], list, 0, ms).typical;
		expect(at(1.5 * 3_600_000)).toEqual({ p25: 1, p75: 2 });
		expect(at(0)).toEqual({ p25: 5, p75: 6 });
		expect(at(1.5 * 3_600_000, [typical[0]!, null, typical[2]!])).toBeNull();
	});

	it("handles no points and no typical", () => {
		const tiles = buildMemoryTiles([], [], []);
		expect(tiles.nowBytes).toBe(0);
		expect(tiles.typical).toBeNull();
		expect(tiles.terminals.share).toBe(0);
		expect(tiles.growth).toEqual({ terminals: 0, notAttributed: 0 });
	});
});

describe("buildTerminalTable", () => {
	it("merges renderer and main into one row per session", () => {
		const table = buildTerminalTable(
			[
				row({ side: "renderer", estLast: 10 * MB, rows: 100, deltaRun: MB }),
				row({ side: "main", estLast: 8 * MB, rows: 100, deltaRun: MB }),
			],
			{},
			workspaces,
			50 * MB,
		);
		const terminals = table.filter((r) => r.key === "s1");
		expect(terminals).toHaveLength(1);
		expect(terminals[0]).toMatchObject({
			rendererEst: 10 * MB,
			mainEst: 8 * MB,
			total: 18 * MB,
			workspace: "alpha",
			share: 1,
			deltaRun: 2 * MB,
		});
	});

	it("falls back label to provider then shell, kind to provider ?? shell", () => {
		const table = buildTerminalTable(
			[
				row({ sessionId: "a", processSessionId: "pa", provider: "claude" }),
				row({ sessionId: "b", processSessionId: "pb", provider: "codex" }),
				row({ sessionId: "c", processSessionId: null, workspaceId: null }),
			],
			{ pa: "my agent" },
			workspaces,
			0,
		);
		const by = (k: string) => table.find((r) => r.key === k);
		expect(by("a")).toMatchObject({ label: "my agent", kind: "claude" });
		expect(by("b")).toMatchObject({ label: "codex", kind: "codex" });
		expect(by("c")).toMatchObject({
			label: "shell",
			kind: "shell",
			workspace: "—",
		});
	});

	it("fills label, kind and workspace from later rows", () => {
		const table = buildTerminalTable(
			[
				row({ side: "renderer", processSessionId: null, workspaceId: null }),
				row({
					side: "main",
					processSessionId: "p1",
					workspaceId: "w1",
					provider: "claude",
				}),
			],
			{ p1: "named" },
			workspaces,
			0,
		);
		expect(table[0]).toMatchObject({
			label: "named",
			kind: "claude",
			workspace: "alpha",
		});
		expect(table[table.length - 1]?.kind).toBe("—");
	});

	it("appends not attributed and all terminals rows", () => {
		const table = buildTerminalTable(
			[
				row({ sessionId: "a", side: "renderer", estLast: 10 * MB, rows: 5 }),
				row({ sessionId: "b", side: "renderer", estLast: 30 * MB, rows: 7 }),
				row({ sessionId: "b", side: "main", estLast: 20 * MB, rows: 7 }),
			],
			{},
			workspaces,
			99 * MB,
		);
		const na = table[table.length - 2];
		const all = table[table.length - 1];
		expect(na).toMatchObject({ key: "not-attributed", total: 99 * MB });
		expect(all).toMatchObject({
			key: "all-terminals",
			rows: 12,
			rendererEst: 40 * MB,
			mainEst: 20 * MB,
			total: 60 * MB,
		});
		expect(table.find((r) => r.key === "b")?.share).toBeCloseTo(50 / 60);
	});

	it("lists released terminals but totals and shares only held ones", () => {
		const table = buildTerminalTable(
			[
				row({
					sessionId: "a",
					side: "renderer",
					state: "exited",
					held: false,
					estLast: 10 * MB,
					rows: 50,
					deltaRun: MB,
				}),
				row({
					sessionId: "b",
					side: "renderer",
					estLast: 5 * MB,
					rows: 7,
					deltaRun: MB,
				}),
				row({
					sessionId: "c",
					side: "main",
					state: "exited",
					estLast: 15 * MB,
					rows: 9,
					deltaRun: MB,
				}),
			],
			{},
			workspaces,
			0,
		);
		const by = (k: string) => table.find((r) => r.key === k);
		// Released history: listed, but holds nothing now.
		expect(by("a")).toMatchObject({
			state: "exited",
			held: false,
			rows: 0,
			rendererEst: null,
			mainEst: null,
			releasedEst: { renderer: 10 * MB, main: null },
			total: 0,
			share: null,
			deltaRun: null,
		});
		// Exited but still held: counted.
		expect(by("c")).toMatchObject({ state: "exited", held: true });
		expect(by("c")?.share).toBeCloseTo(15 / 20);
		expect(by("b")?.share).toBeCloseTo(5 / 20);
		expect(by("all-terminals")).toMatchObject({
			rows: 16,
			rendererEst: 5 * MB,
			mainEst: 15 * MB,
			total: 20 * MB,
			deltaRun: 2 * MB,
		});
		expect(table.filter((r) => r.held).map((r) => r.key)).toEqual(["b", "c"]);
	});

	it("shows only the held side of a partly released session as current", () => {
		// Finding C6: a 9,600,000 B renderer entry released, its 3,840,000 B
		// main mirror still held.
		const table = buildTerminalTable(
			[
				row({
					side: "renderer",
					held: false,
					estLast: 9_600_000,
					rows: 800,
					deltaRun: 9_600_000,
				}),
				row({
					side: "main",
					estLast: 3_840_000,
					rows: 320,
					deltaRun: 3_840_000,
				}),
			],
			{},
			workspaces,
			0,
		);
		const all = table[table.length - 1];
		expect(table[0]).toMatchObject({
			held: true,
			rows: 320,
			rendererEst: null,
			mainEst: 3_840_000,
			releasedEst: { renderer: 9_600_000, main: null },
			total: 3_840_000,
			share: 1,
		});
		expect(all).toMatchObject({
			key: "all-terminals",
			rows: 320,
			rendererEst: 0,
			mainEst: 3_840_000,
			total: 3_840_000,
		});
		expect(table[0].total).toBeLessThanOrEqual(all.total);
		expect(table[0].deltaRun).toBe(3_840_000);
		expect(table[0].deltaRun).toBeLessThanOrEqual(all.deltaRun ?? 0);
	});
});
