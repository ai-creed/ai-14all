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
			data: {
				points: [onePoint],
				terminals: [],
				baselineBytes: 83,
				runGrowth: { terminals: 5, notAttributed: 7 },
			},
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

	it("exposes the series baseline bytes", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		expect(result.current.baselineBytes).toBe(0);
		await waitFor(() => expect(result.current.status).toBe("live"));
		expect(result.current.baselineBytes).toBe(83);
	});

	it("exposes the run-wide growth from the series read", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		expect(result.current.runGrowth).toEqual({
			terminals: 0,
			notAttributed: 0,
		});
		await waitFor(() => expect(result.current.status).toBe("live"));
		expect(result.current.runGrowth).toEqual({
			terminals: 5,
			notAttributed: 7,
		});
	});

	it("requests only the newest 48 typical hours of a long run", async () => {
		memory.runs.mockResolvedValue({
			ok: true,
			data: [{ ...run("r2", "open"), awakeMs: 60 * 3_600_000 }],
		});
		// The IPC refuses more than 48 hours.
		memory.typical.mockImplementation(async (_id: string, hours: number[]) =>
			hours.length > 48
				? { ok: false, reason: "bad-request" }
				: {
						ok: true,
						data: hours.map((hour) => ({ hour, p25: 1, p75: 2, runs: 3 })),
					},
		);
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		const hours = Array.from({ length: 48 }, (_, i) => 13 + i);
		expect(memory.typical).toHaveBeenCalledWith("r2", hours);
		expect(result.current.typical.map((b) => b?.hour)).toEqual(hours);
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

	it("a failed findings read is unavailable, not an empty list", async () => {
		memory.findings.mockResolvedValue({ ok: false, reason: "query-failed" });
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		expect(result.current.findingsAvailable).toBe(false);
		expect(result.current.findings).toEqual([]);
	});

	it("keeps the run's known findings when a later findings read fails", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		expect(result.current.findingsAvailable).toBe(true);
		expect(result.current.findings).toEqual([finding]);
		memory.findings.mockResolvedValue({ ok: false, reason: "busy" });
		act(() => result.current.setRange("1h"));
		await waitFor(() => expect(result.current.findingsAvailable).toBe(false));
		expect(result.current.findings).toEqual([finding]);
		// Another run's findings are not this run's.
		act(() => result.current.setRunId("r1"));
		await waitFor(() => expect(result.current.runId).toBe("r1"));
		expect(result.current.findings).toEqual([]);
		expect(result.current.findingsAvailable).toBe(false);
	});

	it("a failed typical read is unavailable, unlike a run with no baseline", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		expect(result.current.typicalAvailable).toBe(true);
		memory.typical.mockResolvedValue({ ok: false, reason: "query-failed" });
		act(() => result.current.setRange("1h"));
		await waitFor(() => expect(result.current.typicalAvailable).toBe(false));
		expect(result.current.typical).toEqual([]);
		expect(result.current.status).toBe("live");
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

	it("runs envelope failure yields error", async () => {
		memory.runs.mockResolvedValue({ ok: false, reason: "busy" });
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("error"));
	});

	it("zero runs yields empty", async () => {
		memory.runs.mockResolvedValue({ ok: true, data: [] });
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("empty"));
		expect(result.current.runId).toBeNull();
	});

	it("stays loading and fetches once until the snapshot arrives", async () => {
		let resolve: (v: unknown) => void = () => {};
		memory.getStatus.mockReturnValue(new Promise((r) => (resolve = r)));
		const { result } = renderHook(() => useMemoryViewData());
		await act(async () => {});
		expect(result.current.status).toBe("loading");
		expect(memory.runs).not.toHaveBeenCalled();
		let acked = true;
		await act(async () => {
			acked = await result.current.ack("f1");
		});
		expect(acked).toBe(false);
		expect(memory.ack).not.toHaveBeenCalled();
		await act(async () => resolve({ captureOn: true, status: null }));
		await waitFor(() => expect(result.current.status).toBe("live"));
		expect(memory.runs).toHaveBeenCalledTimes(1);
	});

	it("ack resolves false when IPC rejects", async () => {
		memory.ack.mockRejectedValue(new Error("boom"));
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		let acked = true;
		await act(async () => {
			acked = await result.current.ack("f1");
		});
		expect(acked).toBe(false);
	});

	it("falls back to the newest run when the selection disappears", async () => {
		const { result } = renderHook(() => useMemoryViewData());
		await waitFor(() => expect(result.current.status).toBe("live"));
		memory.runs.mockResolvedValue({ ok: true, data: [run("r3", "open")] });
		act(() => result.current.setRunId("r1"));
		await waitFor(() => expect(result.current.runId).toBe("r3"));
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
