// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MemoryRunChart } from "../../../../../src/features/insights/memory/components/MemoryRunChart.js";
import type {
	InsightsMemoryFinding,
	InsightsMemoryPoint,
	InsightsMemoryRun,
} from "../../../../../shared/contracts/commands.js";
import type { MemoryTypicalEntry } from "../../../../../src/features/insights/memory/logic/memory-view-model.js";

const MB = 1024 * 1024;
const H = 3_600_000;
const LAUNCH = new Date(2026, 10, 27, 14, 2).getTime();

function point(
	ts: number,
	total: number,
	terminalsEst: number,
	awakeMs = ts - LAUNCH,
) {
	return {
		ts,
		awakeMs,
		total,
		terminalsEst,
		notAttributed: total - terminalsEst,
		series: {} as InsightsMemoryPoint["series"],
		rendererStale: false,
		aggregated: false,
	} satisfies InsightsMemoryPoint;
}

function finding(
	id: string,
	severity: InsightsMemoryFinding["severity"],
	firstSeen: number,
): InsightsMemoryFinding {
	return {
		findingId: id,
		appRunId: "run-now",
		rule: "heap-trend",
		process: "renderer",
		subject: null,
		severity,
		state: "open",
		firstSeen,
		lastSeen: firstSeen,
		acknowledgedAt: null,
		evidence: {},
	};
}

function run(
	appRunId: string,
	launchedAt: number,
	overrides: Partial<InsightsMemoryRun> = {},
): InsightsMemoryRun {
	return {
		appRunId,
		launchedAt,
		endedAt: launchedAt + 28 * H,
		end: "quit",
		awakeMs: 28 * H,
		peakTotal: 1210 * MB,
		findings: { critical: 0, warning: 0, notice: 0 },
		...overrides,
	};
}

const points = [0, 1, 2, 3].map((i) =>
	point(LAUNCH + i * H, (600 + i * 100) * MB, (40 + i * 10) * MB),
);
const typical: MemoryTypicalEntry[] = [
	{ hour: 0, p25: 500 * MB, p75: 700 * MB, runs: 5 },
	null,
	{ hour: 2, p25: 600 * MB, p75: 900 * MB, runs: 5 },
];
const runs = [
	run("run-now", LAUNCH, {
		endedAt: null,
		end: "open",
		peakTotal: 900 * MB,
		findings: { critical: 1, warning: 1, notice: 0 },
	}),
	run("run-prev", LAUNCH - 3 * 24 * H),
];
const findings = [
	finding("f1", "critical", LAUNCH + 1.5 * H),
	finding("f2", "notice", LAUNCH + 2.5 * H),
];

function renderChart(overrides: Record<string, unknown> = {}) {
	const props = {
		points,
		typical,
		findings,
		baselineBytes: 83 * MB,
		range: "run" as const,
		onRange: vi.fn(),
		runs,
		runId: "run-now",
		onRun: vi.fn(),
		...overrides,
	};
	const view = render(<MemoryRunChart {...props} />);
	return { ...view, props };
}

describe("MemoryRunChart", () => {
	it("draws the electron baseline line with its label", () => {
		const { container } = renderChart();
		expect(container.querySelectorAll(".mem-chart .baseline")).toHaveLength(1);
		expect(
			container.querySelector(".mem-chart-wrap .mem-base-label")?.textContent,
		).toBe("electron baseline");
	});

	it("draws total and terminals lines and the typical band", () => {
		const { container } = renderChart();
		expect(container.querySelector(".mem-chart .total")).toBeTruthy();
		expect(container.querySelector(".mem-chart .term")).toBeTruthy();
		// two non-null typical hours → two band segments
		expect(container.querySelectorAll(".mem-chart .band")).toHaveLength(2);
	});

	it("renders one marker per finding, keyed by severity", () => {
		const { container } = renderChart();
		const markers = container.querySelectorAll(".mem-chart .marker");
		expect(markers).toHaveLength(2);
		expect(markers[0].classList.contains("is-critical")).toBe(true);
		expect(markers[1].classList.contains("is-notice")).toBe(true);
		expect(container.querySelectorAll(".mem-chart-wrap .mk")).toHaveLength(2);
	});

	it("range buttons call onRange and mark the active one pressed", () => {
		const { props } = renderChart({ range: "24h" });
		const btn24 = screen.getByRole("button", { name: "24h" });
		expect(btn24.getAttribute("aria-pressed")).toBe("true");
		expect(
			screen
				.getByRole("button", { name: "whole run" })
				.getAttribute("aria-pressed"),
		).toBe("false");
		fireEvent.click(screen.getByRole("button", { name: "1h" }));
		fireEvent.click(screen.getByRole("button", { name: "whole run" }));
		expect(props.onRange).toHaveBeenNthCalledWith(1, "1h");
		expect(props.onRange).toHaveBeenNthCalledWith(2, "run");
	});

	it("run picker lists runs with launched, length, peak and findings", () => {
		const { props } = renderChart();
		const trigger = screen.getByRole("button", { name: /this run/ });
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(trigger);
		const options = screen.getAllByRole("option");
		expect(options).toHaveLength(2);
		expect(options[0].getAttribute("aria-selected")).toBe("true");
		expect(options[0].textContent).toContain("this run");
		expect(options[0].textContent).toContain("900 MB");
		expect(options[0].textContent).toContain("2");
		expect(options[1].textContent).toContain("1d 4h");
		expect(options[1].textContent).toContain("1.18 GB");
		fireEvent.click(options[1]);
		expect(props.onRun).toHaveBeenCalledWith("run-prev");
		expect(screen.queryAllByRole("option")).toHaveLength(0);
	});

	it("names the focusable chart with its summary", () => {
		const { container } = renderChart();
		const chart = screen.getByRole("group", { name: /app memory/i });
		expect(chart).toBe(container.querySelector(".mem-chart-wrap"));
		expect(chart.getAttribute("aria-label")).toMatch(
			/app memory.*900 MB.*peak 900 MB.*2 findings in view/i,
		);
	});

	it("counts only the findings marked in view", () => {
		renderChart({
			findings: [...findings, finding("f0", "warning", LAUNCH - H)],
		});
		expect(
			screen
				.getByRole("group", { name: /app memory/i })
				.getAttribute("aria-label"),
		).toMatch(/2 findings in view/);
	});

	it("shows a crosshair tooltip with total and terminals est. on keyboard focus", () => {
		const { container } = renderChart();
		const wrap = container.querySelector(".mem-chart-wrap") as HTMLElement;
		fireEvent.keyDown(wrap, { key: "End" });
		const tip = container.querySelector(".mem-tip");
		expect(tip?.textContent).toContain("app total");
		expect(tip?.textContent).toContain("900 MB");
		expect(tip?.textContent).toContain("terminals est.");
		expect(tip?.textContent).toContain("70 MB");
		expect(container.querySelector(".mem-chart .xhair")).toBeTruthy();
		fireEvent.keyDown(wrap, { key: "ArrowLeft" });
		expect(container.querySelector(".mem-tip")?.textContent).toContain(
			"800 MB",
		);
		fireEvent.blur(wrap);
		expect(container.querySelector(".mem-tip")).toBeNull();
	});

	it("places each typical band where the run's awake uptime is in that hour", () => {
		// Two awake hours, ten hours asleep, then one more awake hour.
		const slept = [
			point(LAUNCH, 600 * MB, 40 * MB, 0),
			point(LAUNCH + H, 650 * MB, 40 * MB, H),
			point(LAUNCH + 2 * H - 30_000, 700 * MB, 40 * MB, 2 * H - 30_000),
			point(LAUNCH + 12 * H + 30_000, 710 * MB, 40 * MB, 2 * H + 30_000),
			point(LAUNCH + 13 * H, 720 * MB, 40 * MB, 3 * H),
		];
		const { container } = renderChart({
			points: slept,
			findings: [],
			typical: [
				null,
				{ hour: 1, p25: 500 * MB, p75: 800 * MB, runs: 5 },
				{ hour: 2, p25: 600 * MB, p75: 900 * MB, runs: 5 },
			],
		});
		const bands = container.querySelectorAll(".mem-chart .band");
		expect(bands).toHaveLength(2);
		const wallX = (ts: number) => ((ts - LAUNCH) / (13 * H)) * 1000;
		// Hour 1 ends at the pre-suspend sample; it does not cover the sleep.
		const x1 = Number(bands[0].getAttribute("x"));
		const end1 = x1 + Number(bands[0].getAttribute("width"));
		expect(x1).toBeCloseTo(wallX(LAUNCH + H), 1);
		expect(end1).toBeCloseTo(wallX(LAUNCH + 2 * H - 30_000), 1);
		const x = Number(bands[1].getAttribute("x"));
		const width = Number(bands[1].getAttribute("width"));
		// Starts at the resume sample, not at launch + 2 wall hours.
		expect(x).toBeCloseTo(wallX(LAUNCH + 12 * H + 30_000), 1);
		expect(x + width).toBeCloseTo(1000, 1);

		const wrap = container.querySelector(".mem-chart-wrap") as HTMLElement;
		fireEvent.keyDown(wrap, { key: "End" });
		fireEvent.keyDown(wrap, { key: "ArrowLeft" });
		// The resumed sample is in awake hour 2, so its tooltip shows that band.
		expect(container.querySelector(".mem-tip")?.textContent).toContain(
			"typical 600 MB–900 MB",
		);
		fireEvent.keyDown(wrap, { key: "ArrowLeft" });
		// The pre-suspend sample is in awake hour 1.
		expect(container.querySelector(".mem-tip")?.textContent).toContain(
			"typical 500 MB–800 MB",
		);
	});

	it("labels the chart measured when every point's series is measured", () => {
		const measured = points.map((p) => ({
			...p,
			series: {
				...p.series,
				gpu: { bytes: 50 * MB, label: "measured" as const },
			},
		}));
		const { container } = renderChart({ points: measured });
		expect(
			container.querySelector('[data-zone="memory-run"] .idb-cell-h .k')
				?.textContent,
		).toBe("app memory · measured");
	});

	it("labels the chart approximate when any point carries an approximate series", () => {
		const mixed = points.map((p, i) => ({
			...p,
			series: {
				...p.series,
				gpu: {
					bytes: 50 * MB,
					label: i === 0 ? ("approximate" as const) : ("measured" as const),
				},
			},
		}));
		const { container } = renderChart({ points: mixed });
		expect(
			container.querySelector('[data-zone="memory-run"] .idb-cell-h .k')
				?.textContent,
		).toBe("app memory · approximate");
		const wrap = container.querySelector(".mem-chart-wrap") as HTMLElement;
		expect(wrap.getAttribute("aria-label")).toMatch(
			/^App memory \(approximate\) over this run/,
		);
		fireEvent.keyDown(wrap, { key: "Home" });
		expect(container.querySelector(".mem-tip")?.textContent).toContain(
			"app total · approximate",
		);
		fireEvent.keyDown(wrap, { key: "End" });
		expect(container.querySelector(".mem-tip")?.textContent).toContain(
			"app total · measured",
		);
	});

	it("shows the empty message but keeps the run picker when there are no points", () => {
		const { container } = renderChart({ points: [], findings: [] });
		expect(screen.getByText("no memory samples yet")).toBeTruthy();
		expect(container.querySelector(".mem-chart")).toBeNull();
		expect(screen.getByRole("button", { name: /this run/ })).toBeTruthy();
	});
});
