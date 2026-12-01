import type { RendererProcessMetrics } from "../../shared/models/memory-report.js";

type MetricsProcess = Pick<
	NodeJS.Process,
	"pid" | "getProcessMemoryInfo" | "getHeapStatistics" | "getBlinkMemoryInfo"
>;

const KB = 1024;

// All Electron memory APIs report kilobytes; payloads are bytes. A rejecting
// getProcessMemoryInfo rejects the promise (the caller swallows).
export async function collectRendererProcessMetrics(
	proc: MetricsProcess,
): Promise<RendererProcessMetrics> {
	const info = await proc.getProcessMemoryInfo();
	const heap = proc.getHeapStatistics();
	const blink = proc.getBlinkMemoryInfo();
	return {
		pid: proc.pid,
		privateBytes: info.private * KB,
		heapUsedBytes: heap.usedHeapSize * KB,
		heapTotalBytes: heap.totalHeapSize * KB,
		blinkAllocatedBytes: blink.allocated * KB,
		blinkTotalBytes: blink.total * KB,
	};
}
