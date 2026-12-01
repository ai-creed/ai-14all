import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRendererMemoryReporter } from "../../../../../src/features/insights/memory/hooks/use-renderer-memory-reporter.js";
import type { RendererMemoryReport } from "../../../../../shared/models/memory-report.js";

const report = { tag: "r" } as unknown as RendererMemoryReport;

describe("useRendererMemoryReporter", () => {
	const reportRendererMemory = vi.fn();

	beforeEach(() => {
		vi.useFakeTimers();
		reportRendererMemory.mockReset();
		reportRendererMemory.mockResolvedValue(undefined);
		(window as unknown as { ai14all: unknown }).ai14all = {
			insights: { reportRendererMemory },
		};
	});

	afterEach(() => {
		vi.useRealTimers();
		delete (window as unknown as { ai14all?: unknown }).ai14all;
	});

	it("does nothing while disabled", () => {
		const getReport = vi.fn(() => report);
		renderHook(() => useRendererMemoryReporter(getReport, false));
		vi.advanceTimersByTime(120_000);
		expect(reportRendererMemory).not.toHaveBeenCalled();
		expect(getReport).not.toHaveBeenCalled();
	});

	it("reports at mount and every interval when enabled", () => {
		renderHook(() => useRendererMemoryReporter(() => report, true));
		expect(reportRendererMemory).toHaveBeenCalledTimes(1);
		expect(reportRendererMemory).toHaveBeenCalledWith(report);
		vi.advanceTimersByTime(30_000);
		expect(reportRendererMemory).toHaveBeenCalledTimes(2);
	});

	it("stops on disable and reports immediately on re-enable", () => {
		const { rerender } = renderHook(
			({ on }) => useRendererMemoryReporter(() => report, on),
			{ initialProps: { on: true } },
		);
		rerender({ on: false });
		vi.advanceTimersByTime(120_000);
		expect(reportRendererMemory).toHaveBeenCalledTimes(1);
		rerender({ on: true });
		expect(reportRendererMemory).toHaveBeenCalledTimes(2);
	});

	it("keeps reporting after a rejection", async () => {
		reportRendererMemory.mockRejectedValueOnce(new Error("x"));
		renderHook(() => useRendererMemoryReporter(() => report, true));
		await vi.advanceTimersByTimeAsync(30_000);
		expect(reportRendererMemory).toHaveBeenCalledTimes(2);
	});

	it("also swallows a synchronous throw from getReport", () => {
		const getReport = vi
			.fn<() => RendererMemoryReport>()
			.mockImplementationOnce(() => {
				throw new Error("boom");
			})
			.mockReturnValue(report);
		renderHook(() => useRendererMemoryReporter(getReport, true));
		vi.advanceTimersByTime(30_000);
		expect(reportRendererMemory).toHaveBeenCalledTimes(1);
	});

	it("reads the latest getReport via a ref", () => {
		const a = { tag: "a" } as unknown as RendererMemoryReport;
		const b = { tag: "b" } as unknown as RendererMemoryReport;
		const { rerender } = renderHook(
			({ g }) => useRendererMemoryReporter(g, true),
			{ initialProps: { g: () => a } },
		);
		rerender({ g: () => b });
		vi.advanceTimersByTime(30_000);
		expect(reportRendererMemory).toHaveBeenLastCalledWith(b);
	});

	it("clears the timer on unmount", () => {
		const { unmount } = renderHook(() =>
			useRendererMemoryReporter(() => report, true),
		);
		unmount();
		vi.advanceTimersByTime(120_000);
		expect(reportRendererMemory).toHaveBeenCalledTimes(1);
	});
});
