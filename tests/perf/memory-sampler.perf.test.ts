import { describe, expect, it } from "vitest";
import { MemorySampler } from "../../electron/main/services/memory-sampler.js";
import { PtyMirror } from "../../services/pty-inspect/pty-mirror.js";

const MIRRORS = 20;
const ROWS = 10_000;

async function buildMirror(): Promise<PtyMirror> {
	const mirror = new PtyMirror({ cols: 80, rows: 24 });
	let data = "";
	for (let i = 0; i < ROWS; i++) data += `line ${i}\r\n`;
	mirror.write(data);
	await mirror.drained();
	return mirror;
}

describe("MemorySampler perf", () => {
	it("tick < 5 ms with 20 mirrors of 10 000 rows", async () => {
		const mirrors = await Promise.all(
			Array.from({ length: MIRRORS }, () => buildMirror()),
		);
		expect(mirrors[0].rowsHeld).toBeGreaterThan(5_000);
		const service = mirrors.map((mirror, i) => ({
			sessionId: `s${i}`,
			mirror,
		}));
		let produced = 0;
		const sampler = new MemorySampler({
			appRunId: "run",
			produce: () => {
				produced++;
			},
			getAppMetrics: () => [],
			readMainPrivateBytes: async () => 1,
			getMainHeap: () => ({
				heapUsed: 1,
				heapTotal: 1,
				external: 1,
				arrayBuffers: 1,
			}),
			mirrorSources: () => ({
				service,
				catalog: [],
				liveSessionIds: new Set(service.map((e) => e.sessionId)),
			}),
			insightsWindowOpen: () => false,
			powerMonitor: {
				on: () => undefined as never,
				off: () => undefined as never,
			},
			onMonitor: () => undefined,
		});
		sampler.start();
		// The private-bytes read is async; let the first one settle.
		await new Promise((r) => setTimeout(r, 0));
		const durations: number[] = [];
		for (let i = 0; i < 50; i++) {
			const t0 = performance.now();
			sampler.sampleNow();
			durations.push(performance.now() - t0);
		}
		sampler.stop();
		expect(produced).toBe(50);
		durations.sort((a, b) => a - b);
		expect(durations[25]).toBeLessThan(5);
	});
});
