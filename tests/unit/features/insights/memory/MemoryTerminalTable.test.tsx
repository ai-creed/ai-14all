// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type {
	InsightsMemoryPoint,
	InsightsMemoryTerminalRow,
} from "../../../../../shared/contracts/commands.js";
import { MemoryProcesses } from "../../../../../src/features/insights/memory/components/MemoryProcesses.js";
import { MemoryTerminalTable } from "../../../../../src/features/insights/memory/components/MemoryTerminalTable.js";
import { buildTerminalTable } from "../../../../../src/features/insights/memory/logic/memory-view-model.js";
import type { WorkspaceIndex } from "../../../../../src/features/insights/workspaceRows.js";

const MB = 1024 * 1024;
const H = 3_600_000;

function term(
	sessionId: string,
	side: InsightsMemoryTerminalRow["side"],
	estMB: number,
	overrides: Partial<InsightsMemoryTerminalRow> = {},
): InsightsMemoryTerminalRow {
	return {
		sessionId,
		side,
		processSessionId: `ps-${sessionId}`,
		workspaceId: "ws1",
		worktreeId: "wt1",
		provider: "claude",
		state: "live",
		held: true,
		rows: 1000,
		estLast: estMB * MB,
		deltaRun: 1 * MB,
		...overrides,
	};
}

const workspaces: WorkspaceIndex = [
	{
		workspaceId: "ws1",
		title: "blackroom",
		repoId: null,
		rootPath: "/repo",
		worktreeCount: 1,
	},
];

function table(rows: InsightsMemoryTerminalRow[], notAttributed = 500 * MB) {
	return buildTerminalTable(
		rows,
		{ "ps-a": "claude main", "ps-b": "zsh" },
		workspaces,
		notAttributed,
	);
}

function point(
	i: number,
	overrides: Partial<InsightsMemoryPoint> = {},
): InsightsMemoryPoint {
	return {
		ts: i * H,
		awakeMs: i * H,
		total: 1000 * MB,
		terminalsEst: 40 * MB,
		notAttributed: 960 * MB,
		series: {
			main: { bytes: 300 * MB, label: "measured" },
			renderer: { bytes: 250 * MB, label: "measured" },
			insightsWindow: null,
			gpu: { bytes: 200 * MB, label: "approximate" },
			helpers: { bytes: 100 * MB, label: "approximate" },
			mainHeap: { bytes: 120 * MB, label: "measured" },
			rendererHeap: { bytes: 140 * MB, label: "measured" },
		},
		rendererStale: false,
		aggregated: false,
		...overrides,
	};
}

function cellFor(container: HTMLElement, name: RegExp): HTMLElement {
	const cells = [
		...container.querySelectorAll<HTMLElement>(".mem-procs .idb-cell"),
	];
	const cell = cells.find((c) =>
		name.test(c.querySelector(".idb-cell-h .k")?.textContent ?? ""),
	);
	if (!cell) throw new Error(`no process cell ${name}`);
	return cell;
}

describe("MemoryTerminalTable", () => {
	it("an orphan row shows `orphan`", () => {
		render(
			<MemoryTerminalTable
				rows={table([
					term("a", "renderer", 10),
					term("b", "renderer", 8, { state: "orphan", provider: null }),
				])}
				hasSamples
				totalLabel="measured"
			/>,
		);
		expect(screen.getByText("! orphan")).toBeInTheDocument();
		expect(screen.getByText("● live")).toBeInTheDocument();
	});

	it("the all terminals total equals the sum of terminal totals", () => {
		const { container } = render(
			<MemoryTerminalTable
				rows={table([
					term("a", "renderer", 10),
					term("a", "main", 9.5),
					term("b", "renderer", 2.5),
				])}
				hasSamples
				totalLabel="measured"
			/>,
		);
		const totals = container.querySelector(".row-total");
		const cells = [...(totals?.querySelectorAll(".cell") ?? [])].map(
			(c) => c.textContent,
		);
		expect(cells[0]).toBe("all terminals");
		expect(cells).toContain("22.0 MB");
		expect(cells).toContain("12.5 MB");
		expect(cells).toContain("9.5 MB");
	});

	it("marks a released side as history and keeps it out of the row total", () => {
		const { container } = render(
			<MemoryTerminalTable
				rows={table([
					term("a", "renderer", 9.6, { held: false, state: "exited" }),
					term("a", "main", 3.6),
					term("b", "renderer", 2, { held: false, state: "exited" }),
				])}
				hasSamples
				totalLabel="measured"
			/>,
		);
		const rowCells = (row: Element) =>
			[...row.querySelectorAll(".cell")].map((c) => c.textContent);
		const [a, b] = [...container.querySelectorAll(".row-term")];
		// session · state · rows · renderer · main copy · total · share · Δ
		expect(rowCells(a).slice(3, 6)).toEqual(["released", "3.6 MB", "3.6 MB"]);
		const released = a.querySelectorAll(".cell")[3];
		expect(released.getAttribute("title")).toBe("released · last est. 9.6 MB");
		expect(released.getAttribute("aria-label")).toBe(
			"released, last estimate 9.6 MB",
		);
		expect(rowCells(b).slice(2, 6)).toEqual(["—", "released", "released", "—"]);
		// Δ run counts held sides only; a row holding nothing has none.
		expect(rowCells(a)[7]).toBe("+1.0");
		expect(rowCells(b)[7]).toBe("—");
		const allTotal = parseFloat(
			rowCells(container.querySelector(".row-total")!)[5] ?? "",
		);
		expect(allTotal).toBe(3.6);
		for (const row of container.querySelectorAll(".row-term")) {
			const total = parseFloat(rowCells(row)[5] ?? "");
			if (!Number.isNaN(total)) expect(total).toBeLessThanOrEqual(allTotal);
		}
	});

	it("renders the not attributed row and the footnote", () => {
		const { container } = render(
			<MemoryTerminalTable
				rows={table([term("a", "renderer", 10)])}
				hasSamples
				totalLabel="measured"
			/>,
		);
		const other = container.querySelector(".row-other");
		expect(other?.querySelector(".cell")?.textContent).toBe("not attributed");
		expect(other?.textContent).toContain("500 MB");
		expect(
			screen.getByText(
				/estimates cover terminal cell storage; drawing layer and DOM excluded/,
			),
		).toBeInTheDocument();
	});

	it("empty rows render the no-samples copy", () => {
		render(
			<MemoryTerminalTable
				rows={table([], 0)}
				hasSamples={false}
				totalLabel="measured"
			/>,
		);
		expect(screen.getByText("no memory samples yet")).toBeInTheDocument();
		expect(screen.queryByText("all terminals")).not.toBeInTheDocument();
	});

	it("labels the not attributed row approximate when totals are", () => {
		const { container } = render(
			<MemoryTerminalTable
				rows={table([term("a", "renderer", 10)])}
				hasSamples
				totalLabel="approximate"
			/>,
		);
		const cells = container.querySelectorAll(".row-other .cell");
		expect(cells[1].textContent).toBe("approximate − est.");
	});

	it("Δ run shows signed values, including negative and zero", () => {
		const { container } = render(
			<MemoryTerminalTable
				rows={table([
					term("a", "renderer", 30, { deltaRun: 2 * MB }),
					term("b", "renderer", 20, { deltaRun: -1.5 * MB }),
					term("c", "renderer", 10, { deltaRun: 0 }),
				])}
				hasSamples
				totalLabel="measured"
			/>,
		);
		const deltas = [...container.querySelectorAll(".row-term .tt-delta")].map(
			(c) => c.textContent,
		);
		expect(deltas).toEqual(["+2.0", "−1.5", "±0"]);
	});

	it("share bar width is the row's share of all terminals", () => {
		const { container } = render(
			<MemoryTerminalTable
				rows={table([term("a", "renderer", 30), term("b", "renderer", 10)])}
				hasSamples
				totalLabel="measured"
			/>,
		);
		const widths = [
			...container.querySelectorAll<HTMLElement>(".tt-bar .p"),
		].map((b) => b.style.width);
		expect(widths).toEqual(["75%", "25%"]);
	});
});

describe("MemoryProcesses", () => {
	it("renders main, renderer, gpu and helpers; insights window only when present", () => {
		const { container, rerender } = render(
			<MemoryProcesses points={[point(0), point(1)]} />,
		);
		expect(container.querySelectorAll(".mem-procs .idb-cell")).toHaveLength(4);
		const withWindow = point(1);
		withWindow.series = {
			...withWindow.series,
			insightsWindow: { bytes: 90 * MB, label: "measured" },
		};
		rerender(<MemoryProcesses points={[point(0), withWindow]} />);
		expect(container.querySelectorAll(".mem-procs .idb-cell")).toHaveLength(5);
	});

	it("tags an approximate GPU and a measured main", () => {
		const { container } = render(<MemoryProcesses points={[point(0)]} />);
		expect(
			cellFor(container, /^gpu/).querySelector(".idb-cell-h .k")?.textContent,
		).toBe("gpu · approximate");
		expect(
			cellFor(container, /^main/).querySelector(".idb-cell-h .k")?.textContent,
		).toBe("main · measured");
	});

	it("draws a js heap line only where one exists", () => {
		const { container } = render(
			<MemoryProcesses points={[point(0), point(1)]} />,
		);
		expect(
			cellFor(container, /^main/).querySelector(".mem-mini .heap"),
		).toBeTruthy();
		expect(
			cellFor(container, /^gpu/).querySelector(".mem-mini .heap"),
		).toBeNull();
		expect(cellFor(container, /^gpu/).textContent).toContain("no JS heap");
	});

	it("dims and tags the renderer stale when the latest point is stale", () => {
		const { container } = render(
			<MemoryProcesses
				points={[point(0), point(1, { rendererStale: true })]}
			/>,
		);
		const renderer = cellFor(container, /^renderer/);
		expect(renderer.classList.contains("is-stale")).toBe(true);
		expect(renderer.querySelector(".mem-tag")?.textContent).toBe("stale");
		expect(cellFor(container, /^main/).classList.contains("is-stale")).toBe(
			false,
		);
	});

	it("renders nothing without samples", () => {
		const { container } = render(<MemoryProcesses points={[]} />);
		expect(container.querySelector(".mem-procs")).toBeNull();
	});
});
