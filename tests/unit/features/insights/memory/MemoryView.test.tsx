// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	InsightsMemoryFinding,
	InsightsMemoryPoint,
	InsightsMemoryRun,
	InsightsMemoryTerminalRow,
} from "../../../../../shared/contracts/commands.js";
import type { MemoryViewData } from "../../../../../src/features/insights/memory/hooks/use-memory-view-data.js";

const hook = vi.hoisted(() => ({ data: null as unknown }));
vi.mock(
	"../../../../../src/features/insights/memory/hooks/use-memory-view-data.js",
	() => ({ useMemoryViewData: () => hook.data }),
);

import { MemoryView } from "../../../../../src/features/insights/memory/components/MemoryView.js";

const MB = 1024 * 1024;
const H = 3_600_000;
const LAUNCH = new Date(2026, 10, 27, 14, 2).getTime();

const STATE_COPY = {
	loading: "querying local store…",
	empty: "no memory samples yet",
	off: "memory capture is off",
	error: "insights store unavailable",
} as const;

function point(
	i: number,
	overrides: Partial<InsightsMemoryPoint> = {},
): InsightsMemoryPoint {
	return {
		ts: LAUNCH + i * H,
		awakeMs: i * H,
		total: (600 + i * 100) * MB,
		terminalsEst: (40 + i * 10) * MB,
		notAttributed: (560 + i * 90) * MB,
		series: {
			main: { bytes: 300 * MB, label: "measured" },
			renderer: { bytes: 250 * MB, label: "measured" },
			insightsWindow: null,
			gpu: { bytes: 200 * MB, label: "measured" },
			helpers: { bytes: 100 * MB, label: "measured" },
			mainHeap: { bytes: 120 * MB, label: "measured" },
			rendererHeap: { bytes: 140 * MB, label: "measured" },
		},
		rendererStale: false,
		aggregated: false,
		...overrides,
	};
}

function finding(
	findingId: string,
	overrides: Partial<InsightsMemoryFinding> = {},
): InsightsMemoryFinding {
	return {
		findingId,
		appRunId: "run-now",
		rule: "heap-trend",
		process: "renderer",
		subject: null,
		severity: "warning",
		state: "open",
		firstSeen: LAUNCH + 2 * H,
		lastSeen: LAUNCH + 3 * H,
		acknowledgedAt: null,
		evidence: { slopeMBPerH: 4.1, r2: 0.93, windowH: 6 },
		...overrides,
	};
}

const run: InsightsMemoryRun = {
	appRunId: "run-now",
	launchedAt: LAUNCH,
	endedAt: null,
	end: "open",
	awakeMs: 3 * H,
	peakTotal: 900 * MB,
	findings: { critical: 0, warning: 1, notice: 0 },
};

function data(overrides: Partial<MemoryViewData> = {}): MemoryViewData {
	return {
		status: "live",
		runs: [run],
		runId: "run-now",
		setRunId: vi.fn(),
		range: "run",
		setRange: vi.fn(),
		points: [0, 1, 2, 3].map((i) => point(i)),
		terminals: [],
		findings: [finding("mw_1201T1540_heap-trend_9c1e")],
		findingsAvailable: true,
		typical: [],
		typicalAvailable: true,
		baselineBytes: 83 * MB,
		runGrowth: { terminals: 0, notAttributed: 0 },
		ack: vi.fn(async () => true),
		captureOn: true,
		...overrides,
	};
}

function renderView(overrides: Partial<MemoryViewData> = {}) {
	hook.data = data(overrides);
	return render(<MemoryView processLabels={{}} workspaces={[]} />);
}

function expectOnlyState(state: keyof typeof STATE_COPY | null) {
	for (const [key, copy] of Object.entries(STATE_COPY)) {
		if (key === state) expect(screen.getByText(copy)).toBeInTheDocument();
		else expect(screen.queryByText(copy)).not.toBeInTheDocument();
	}
}

describe("MemoryView", () => {
	let writeText: ReturnType<typeof vi.fn>;
	beforeEach(() => {
		writeText = vi.fn(async () => undefined);
		Object.defineProperty(navigator, "clipboard", {
			value: { writeText },
			configurable: true,
		});
	});
	afterEach(() => {
		hook.data = null;
	});

	it("keeps the memory-view test id on the root", () => {
		renderView();
		expect(screen.getByTestId("memory-view")).toBeInTheDocument();
	});

	it("draws the baseline the data hook reports", () => {
		const { container, unmount } = renderView({ baselineBytes: 0 });
		expect(container.querySelector(".mem-base-label")).toBeNull();
		unmount();
		const view = renderView({ baselineBytes: 83 * MB });
		expect(view.container.querySelector(".mem-base-label")).not.toBeNull();
	});

	it("loading shows only the loading line", () => {
		renderView({ status: "loading", points: [], findings: [] });
		expectOnlyState("loading");
	});

	it("empty with no runs shows only the empty state", () => {
		renderView({ status: "empty", runs: [], runId: null, points: [] });
		expectOnlyState("empty");
	});

	it("empty with earlier runs keeps the run picker and the empty copy", () => {
		renderView({ status: "empty", points: [] });
		expectOnlyState("empty");
		expect(
			screen.getByRole("button", { name: /this run/ }),
		).toBeInTheDocument();
	});

	it("error shows only the store-unavailable state", () => {
		renderView({ status: "error", points: [], findings: [] });
		expectOnlyState("error");
	});

	it("live shows tiles, chart and findings and no state copy", () => {
		renderView();
		expectOnlyState(null);
		expect(screen.getByText("app memory now · measured")).toBeInTheDocument();
		expect(screen.getByText("terminals · est.")).toBeInTheDocument();
		expect(screen.getByText("growth this run")).toBeInTheDocument();
		expect(
			screen.getByText("renderer JS heap rising steadily"),
		).toBeInTheDocument();
	});

	it("off shows the off state, still lists findings, acknowledge disabled", () => {
		renderView({ status: "off", captureOn: false });
		expectOnlyState("off");
		expect(
			screen.getByText("renderer JS heap rising steadily"),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "acknowledge" })).toBeDisabled();
	});

	it("acknowledge calls ack with the finding id", async () => {
		const ack = vi.fn(async () => true);
		renderView({ ack });
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "acknowledge" }));
		});
		expect(ack).toHaveBeenCalledWith("mw_1201T1540_heap-trend_9c1e");
	});

	it("an acknowledged finding cannot be acknowledged again", () => {
		renderView({
			findings: [finding("mw_a", { acknowledgedAt: LAUNCH + 3 * H })],
		});
		expect(screen.getByRole("button", { name: "acknowledged" })).toBeDisabled();
	});

	it("copy log ref writes the finding id to the clipboard", async () => {
		renderView();
		expect(
			screen.getByText("mw_1201T1540_heap-trend_9c1e"),
		).toBeInTheDocument();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "copy log ref" }));
		});
		expect(writeText).toHaveBeenCalledWith("mw_1201T1540_heap-trend_9c1e");
		expect(screen.getByRole("button", { name: "copied" })).toBeInTheDocument();
	});

	it("shows severity glyph and word per finding", () => {
		const { container } = renderView({
			findings: [
				finding("mw_c", {
					rule: "orphan-terminal",
					severity: "critical",
					subject: "s1",
				}),
				finding("mw_n", { rule: "above-typical", severity: "notice" }),
			],
		});
		const rows = container.querySelectorAll(".mem-find");
		expect(rows[0].classList.contains("is-critical")).toBe(true);
		expect(rows[0].querySelector(".g")?.textContent).toBe("!");
		expect(rows[0].querySelector(".sev")?.textContent).toBe("critical");
		expect(rows[1].classList.contains("is-notice")).toBe(true);
		expect(rows[1].querySelector(".g")?.textContent).toBe("◆");
	});

	it("no findings shows the passing line", () => {
		renderView({ findings: [] });
		expect(screen.getByText(/no findings this run/)).toBeInTheDocument();
	});

	it("a failed findings read shows findings unavailable, never checks passing", () => {
		const { container } = renderView({
			findings: [],
			findingsAvailable: false,
		});
		expect(screen.getByText(/findings unavailable/)).toBeInTheDocument();
		expect(screen.queryByText(/checks passing/)).not.toBeInTheDocument();
		expect(screen.queryByText(/no findings this run/)).not.toBeInTheDocument();
		const tile = [...container.querySelectorAll(".idb-stat")].find((el) =>
			el.textContent?.startsWith("findings"),
		);
		expect(tile?.querySelector(".v")?.textContent).toBe("—");
		expect(tile?.querySelector(".s")?.textContent).toBe("unavailable");
	});

	it("a failed findings read keeps the last known findings, marked as such", () => {
		const { container } = renderView({ findingsAvailable: false });
		expect(
			screen.getByText("renderer JS heap rising steadily"),
		).toBeInTheDocument();
		expect(
			container.querySelector('[data-zone="memory-findings"] .idb-legend')
				?.textContent,
		).toBe("unavailable · last known");
		expect(screen.getByText(/· last known/, { selector: ".s" })).toBeTruthy();
	});

	it("a failed findings read with only resolved findings known says last known in the tile too", () => {
		const { container } = renderView({
			findings: [finding("mw_r", { state: "resolved" })],
			findingsAvailable: false,
		});
		expect(
			container.querySelector('[data-zone="memory-findings"] .idb-legend')
				?.textContent,
		).toBe("unavailable · last known");
		const tile = [...container.querySelectorAll(".idb-stat")].find((el) =>
			el.textContent?.startsWith("findings"),
		);
		expect(tile?.querySelector(".v")?.textContent).toBe("0");
		expect(tile?.querySelector(".s")?.textContent).toBe(
			"none open · last known",
		);
	});

	it("a failed typical read says the typical range is unavailable", () => {
		renderView({ typical: [], typicalAvailable: false });
		expect(screen.getByText(/typical range unavailable/)).toBeInTheDocument();
		expect(screen.queryByText(/no typical range yet/)).not.toBeInTheDocument();
	});

	it("no typical baseline yet is not reported as unavailable", () => {
		renderView({ typical: [] });
		expect(screen.getByText(/no typical range yet/)).toBeInTheDocument();
	});

	it("tags the now tile stale when the latest renderer part is stale", () => {
		const { container } = renderView({
			points: [point(0), point(1, { rendererStale: true })],
		});
		const tile = container.querySelector(".idb-stat.is-stale");
		expect(tile?.querySelector(".mem-tag")?.textContent).toBe("stale");
	});
	it("labels the headline approximate when the latest point has an approximate series", () => {
		const approx = point(3);
		approx.series = {
			...approx.series,
			gpu: { bytes: 200 * MB, label: "approximate" },
		};
		renderView({ points: [point(0), approx] });
		expect(
			screen.getByText("app memory now · approximate"),
		).toBeInTheDocument();
		expect(
			screen.queryByText("app memory now · measured"),
		).not.toBeInTheDocument();
	});

	it("error copy makes no recovery claims", () => {
		renderView({ status: "error", points: [], findings: [] });
		expect(
			screen.getByText("memory data can't be read right now"),
		).toBeInTheDocument();
		expect(screen.queryByText(/still being recorded/)).not.toBeInTheDocument();
		expect(screen.queryByText(/recover on retry/)).not.toBeInTheDocument();
	});

	it("copy log ref resets to its label after 2 s", async () => {
		vi.useFakeTimers();
		try {
			renderView();
			await act(async () => {
				fireEvent.click(screen.getByRole("button", { name: "copy log ref" }));
			});
			expect(
				screen.getByRole("button", { name: "copied" }),
			).toBeInTheDocument();
			await act(async () => {
				vi.advanceTimersByTime(2000);
			});
			expect(
				screen.getByRole("button", { name: "copy log ref" }),
			).toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it("counts merged terminals held and picks the typical band at the run's awake hour", () => {
		const term = (
			sessionId: string,
			side: InsightsMemoryTerminalRow["side"],
			over: Partial<InsightsMemoryTerminalRow> = {},
		): InsightsMemoryTerminalRow => ({
			sessionId,
			side,
			processSessionId: null,
			workspaceId: null,
			worktreeId: null,
			provider: "claude",
			state: "live",
			held: true,
			rows: 100,
			estLast: 5 * MB,
			deltaRun: 0,
			...over,
		});
		const { container } = renderView({
			runs: [{ ...run, awakeMs: 3.5 * H }],
			terminals: [
				term("a", "renderer"),
				term("a", "main"),
				term("b", "renderer"),
				// Fully released: history, not held.
				term("c", "renderer", { state: "exited", held: false }),
				term("c", "main", { state: "exited", held: false }),
				// Exited but still held.
				term("d", "main", { state: "exited" }),
			],
			typical: [
				{ hour: 0, p25: 100 * MB, p75: 200 * MB, runs: 5 },
				null,
				null,
				{ hour: 3, p25: 700 * MB, p75: 800 * MB, runs: 5 },
			],
		});
		const tiles = [...container.querySelectorAll(".idb-stats--mem .idb-stat")];
		expect(tiles[0].querySelector(".s")?.textContent).toContain(
			"above typical 700 MB–800 MB",
		);
		expect(tiles[1].querySelector(".s")?.textContent).toMatch(/^3 held · /);
	});
});
