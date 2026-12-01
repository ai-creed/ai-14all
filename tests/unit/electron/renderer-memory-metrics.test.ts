import { describe, expect, it } from "vitest";
import { collectRendererProcessMetrics } from "../../../electron/preload/renderer-memory-metrics.js";

type Proc = Parameters<typeof collectRendererProcessMetrics>[0];

const fakeProc = (over: Partial<Proc> = {}): Proc =>
	({
		pid: 42,
		getProcessMemoryInfo: async () => ({
			private: 10,
			residentSet: 0,
			shared: 0,
		}),
		getHeapStatistics: () => ({ usedHeapSize: 20, totalHeapSize: 30 }),
		getBlinkMemoryInfo: () => ({ allocated: 40, total: 50 }),
		...over,
	}) as unknown as Proc;

describe("collectRendererProcessMetrics", () => {
	it("converts KB values to bytes", async () => {
		await expect(collectRendererProcessMetrics(fakeProc())).resolves.toEqual({
			pid: 42,
			privateBytes: 10 * 1024,
			heapUsedBytes: 20 * 1024,
			heapTotalBytes: 30 * 1024,
			blinkAllocatedBytes: 40 * 1024,
			blinkTotalBytes: 50 * 1024,
		});
	});

	it("rejects when getProcessMemoryInfo rejects", async () => {
		await expect(
			collectRendererProcessMetrics(
				fakeProc({
					getProcessMemoryInfo: () => Promise.reject(new Error("boom")),
				}),
			),
		).rejects.toThrow("boom");
	});
});
