import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemoryViewData } from "../../../../../src/features/insights/memory/hooks/use-memory-view-data.js";
import type {
	InsightsMemoryFinding,
	InsightsMemoryRun,
} from "../../../../../shared/contracts/commands.js";

function run(
	id: string,
	end: InsightsMemoryRun["end"] = "quit",
): InsightsMemoryRun {
	return {
		appRunId: id,
		launchedAt: 0,
		endedAt: end === "open" ? null : 1,
		end,
		awakeMs: 2.5 * 3_600_000,
		peakTotal: 1,
		findings: { critical: 0, warning: 0, notice: 0 },
	};
}

const finding = {
	findingId: "f1",
	severity: "warning",
} as InsightsMemoryFinding;
const onePoint = {
	ts: 1,
	total: 10,
	terminalsEst: 1,
	notAttributed: 9,
	series: {},
	rendererStale: false,
	aggregated: false,
};

describe("useMemoryViewData", () => {
	const memory = {
		runs: vi.fn(),
		series: vi.fn(),
		findings: vi.fn(),
		typical: vi.fn(),
		ack: vi.fn(),
		getStatus: vi.fn(),
		onStatus: vi.fn(() => () => {}),
	};

	beforeEach(() => {
		for (const fn of Object.values(memory)) fn.mockReset();
		memory.onStatus.mockImplementation(() => () => {});
		memory.getStatus.mockResolvedValue({ captureOn: true, status: null });
		memory.runs.mockResolvedValue({
			ok: true,
			data: [run("r2", "open"), run("r1")],
		});
		memory.series.mockResolvedValue({
			ok: true,
			data: { points: [onePoint], terminals: [], baselineBytes: 0 },
		});
		memory.findings.mockResolvedValue({ ok: true, data: [finding] });
		memory.typical.mockResolvedValue({ ok: true, data: [null] });
		memory.ack.mockResolvedValue({ ok: true });
		(window as unknown as { ai14all: unknown }).ai14all = {
			insights: { memory },
		};
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("loads the newest run live and requests typical hours 0..ceil(awake)", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		expect(result.current.status).toBe("loading");
		await waitFor(() => expect(result.current.status).toBe("live"));
		expect(result.current.runId).toBe("r2");
		expect(memory.series).toHaveBeenCalledWith("r2", "run");
		expect(memory.typical).toHaveBeenCalledWith("r2", [0, 1, 2, 3]);
		expect(result.current.findings).toEqual([finding]);
	});

	it("off still loads runs and findings; ack resolves false without IPC", async () => {
		memory.getStatus.mockResolvedValue({ captureOn: false, status: null });
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("off"));
		expect(result.current.captureOn).toBe(false);
		expect(result.current.runs).toHaveLength(2);
		expect(result.current.findings).toEqual([finding]);
		let acked = true;
		await act(async () => {
			acked = await result.current.ack("f1");
		});
		expect(acked).toBe(false);
		expect(memory.ack).not.toHaveBeenCalled();
	});

	it("ack calls IPC and refetches findings when capture is on", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		let acked = false;
		await act(async () => {
			acked = await result.current.ack("f1");
		});
		expect(acked).toBe(true);
		expect(memory.ack).toHaveBeenCalledWith("f1");
		expect(memory.findings.mock.calls.length).toBeGreaterThan(1);
	});

	it("an error envelope yields error", async () => {
		memory.series.mockResolvedValue({ ok: false, reason: "query-failed" });
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("error"));
	});

	it("no samples for the current run but earlier runs yields empty with runs", async () => {
		memory.series.mockResolvedValue({
			ok: true,
			data: { points: [], terminals: [], baselineBytes: 0 },
		});
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("empty"));
		expect(result.current.runs.map((r) => r.appRunId)).toEqual(["r2", "r1"]);
	});

	it("range and run changes refetch", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		act(() => result.current.setRange("1h"));
		await waitFor(() => expect(memory.series).toHaveBeenCalledWith("r2", "1h"));
		act(() => result.current.setRunId("r1"));
		await waitFor(() => expect(memory.series).toHaveBeenCalledWith("r1", "1h"));
	});

	it("refetches every 30 s while mounted", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const { result, unmount } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		const before = memory.series.mock.calls.length;
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		expect(memory.series.mock.calls.length).toBeGreaterThan(before);
		unmount();
		const after = memory.series.mock.calls.length;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(memory.series.mock.calls.length).toBe(after);
	});
});
