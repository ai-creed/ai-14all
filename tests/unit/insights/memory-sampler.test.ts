import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	MemorySampler,
	type MemorySamplerDeps,
	compositeCollector,
	samplerMonitorDetail,
} from "../../../electron/main/services/memory-sampler.js";
import type { OutboxEvent } from "../../../services/insights/outbox.js";
import type { AppMemory } from "../../../services/insights/memory/memory-payloads.js";

const HEAP = {
	heapUsed: 2,
	heapTotal: 3,
	external: 4,
	arrayBuffers: 5,
};
const METRICS = {
	pid: 7,
	privateBytes: 1,
	heapUsedBytes: 2,
	heapTotalBytes: 3,
	blinkAllocatedBytes: 4,
	blinkTotalBytes: 5,
};
const REPORT = { entries: [], expected: [] };

function setup(
	overrides: Partial<ConstructorParameters<typeof MemorySampler>[0]> = {},
) {
	const events: OutboxEvent[] = [];
	const power = new EventEmitter();
	const onMonitor = vi.fn();
	let windowOpen = false;
	const sampler = new MemorySampler({
		appRunId: "run1",
		produce: (e) => events.push(e),
		getAppMetrics: () => [],
		readMainPrivateBytes: async () => 1,
		getMainHeap: () => HEAP,
		mirrorSources: () => ({
			service: [],
			catalog: [],
			liveSessionIds: new Set<string>(),
		}),
		insightsWindowOpen: () => windowOpen,
		powerMonitor: power as unknown as MemorySamplerDeps["powerMonitor"],
		onMonitor,
		...overrides,
	});
	return {
		sampler,
		events,
		power,
		onMonitor,
		setWindowOpen: (v: boolean) => {
			windowOpen = v;
		},
	};
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const payload = (e: OutboxEvent) => e.observation.payload as AppMemory;

describe("MemorySampler", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("produces one app.memory per 30 s after start()", async () => {
		const { sampler, events } = setup();
		expect(sampler.isCapturing()).toBe(false);
		sampler.start();
		await settle();
		expect(sampler.isCapturing()).toBe(true);
		expect(events).toHaveLength(0);
		vi.advanceTimersByTime(30_000);
		expect(events).toHaveLength(1);
		expect(events[0].observation.kind).toBe("app.memory");
		vi.advanceTimersByTime(60_000);
		expect(events).toHaveLength(3);
	});

	it("stop() halts sampling and returns []", () => {
		const { sampler, events } = setup();
		sampler.start();
		expect(sampler.stop()).toEqual([]);
		expect(sampler.isCapturing()).toBe(false);
		vi.advanceTimersByTime(120_000);
		expect(events).toHaveLength(0);
	});

	it("sampleNow is a no-op while stopped", () => {
		const { sampler, events } = setup();
		sampler.sampleNow();
		expect(events).toHaveLength(0);
	});

	it("emits suspend/resume markers only while started", () => {
		const { sampler, events, power } = setup();
		sampler.start();
		power.emit("suspend");
		power.emit("resume");
		expect(events.map((e) => e.observation.kind)).toEqual([
			"app.memory.suspend",
			"app.memory.resume",
		]);
		sampler.stop();
		power.emit("suspend");
		power.emit("resume");
		expect(events).toHaveLength(2);
		expect(power.listenerCount("suspend")).toBe(0);
		expect(power.listenerCount("resume")).toBe(0);
	});

	it("reports a throwing marker produce via onMonitor and never escapes the power event", () => {
		const { sampler, power, onMonitor } = setup({
			produce: () => {
				throw new Error("boom");
			},
		});
		sampler.start();
		expect(() => power.emit("suspend")).not.toThrow();
		expect(() => power.emit("resume")).not.toThrow();
		expect(onMonitor).toHaveBeenCalledTimes(2);
		expect(onMonitor).toHaveBeenCalledWith({
			event: "sampler-error",
			message: "boom",
		});
	});

	describe("main private bytes", () => {
		it("produces no sample before the first read resolves", async () => {
			let resolve!: (n: number) => void;
			const { sampler, events } = setup({
				readMainPrivateBytes: () => new Promise((r) => (resolve = r)),
			});
			sampler.start();
			sampler.sampleNow();
			expect(events).toHaveLength(0);
			resolve(5);
			await settle();
			sampler.sampleNow();
			expect(events).toHaveLength(1);
		});

		it("uses the resolved value", async () => {
			const { sampler, events } = setup({
				readMainPrivateBytes: async () => 4096,
			});
			sampler.start();
			await settle();
			sampler.sampleNow();
			expect(payload(events[0]).main.privateBytes).toBe(4096);
			expect(payload(events[0]).main.heapUsed).toBe(HEAP.heapUsed);
		});

		it("reports a rejected read and never emits a stale value", async () => {
			let calls = 0;
			const { sampler, events, onMonitor } = setup({
				readMainPrivateBytes: async () => {
					calls++;
					if (calls > 1) throw new Error("denied");
					return 7;
				},
			});
			sampler.start();
			await settle();
			sampler.sampleNow();
			expect(events).toHaveLength(1);
			await settle();
			expect(onMonitor).toHaveBeenCalledWith({
				event: "sampler-error",
				message: "denied",
			});
		});

		it("never emits 0 when the first read rejects", async () => {
			const { sampler, events, onMonitor } = setup({
				readMainPrivateBytes: async () => {
					throw new Error("nope");
				},
			});
			sampler.start();
			await settle();
			sampler.sampleNow();
			expect(events).toHaveLength(0);
			expect(onMonitor).toHaveBeenCalledWith({
				event: "sampler-error",
				message: "nope",
			});
		});

		it("stop() clears the value and no read happens while stopped", async () => {
			const read = vi.fn(async () => 9);
			const { sampler, events } = setup({ readMainPrivateBytes: read });
			expect(read).not.toHaveBeenCalled();
			sampler.start();
			await settle();
			sampler.stop();
			read.mockClear();
			sampler.sampleNow();
			await vi.advanceTimersByTimeAsync(120_000);
			expect(read).not.toHaveBeenCalled();
			read.mockImplementation(() => new Promise<number>(() => {}));
			sampler.start();
			sampler.sampleNow();
			expect(events).toHaveLength(0);
		});
	});

	it("runEnd() emits app.memory.run-end only while started", () => {
		const { sampler, events } = setup();
		sampler.runEnd();
		expect(events).toHaveLength(0);
		sampler.start();
		sampler.runEnd();
		expect(events.map((e) => e.observation.kind)).toEqual([
			"app.memory.run-end",
		]);
	});

	it("reports sampler-error and produces nothing when a getter throws", async () => {
		const { sampler, events, onMonitor } = setup({
			getAppMetrics: () => {
				throw new Error("boom");
			},
		});
		sampler.start();
		await settle();
		expect(() => vi.advanceTimersByTime(30_000)).not.toThrow();
		expect(events).toHaveLength(0);
		expect(onMonitor).toHaveBeenCalledWith({
			event: "sampler-error",
			message: "boom",
		});
	});

	it("reports slow-tick when a tick exceeds 20 ms", async () => {
		const { sampler, events, onMonitor } = setup();
		vi.spyOn(performance, "now")
			.mockReturnValueOnce(100)
			.mockReturnValueOnce(125);
		sampler.start();
		await settle();
		sampler.sampleNow();
		expect(events).toHaveLength(1);
		expect(onMonitor).toHaveBeenCalledWith({ event: "slow-tick", ms: 25 });
	});

	it("does not report slow-tick for a fast tick", async () => {
		const { sampler, onMonitor } = setup();
		vi.spyOn(performance, "now")
			.mockReturnValueOnce(100)
			.mockReturnValueOnce(105);
		sampler.start();
		await settle();
		sampler.sampleNow();
		expect(onMonitor).not.toHaveBeenCalled();
	});

	it("includes held renderer parts in the sample", async () => {
		const { sampler, events, setWindowOpen } = setup();
		setWindowOpen(true);
		sampler.start();
		await settle();
		sampler.acceptRendererPart("main-window", {
			metrics: METRICS,
			report: REPORT,
		});
		sampler.acceptRendererPart("insights-window", {
			metrics: { ...METRICS, pid: 8 },
			report: REPORT,
		});
		sampler.sampleNow();
		const p = payload(events[0]);
		expect(p.mainWindow?.pid).toBe(7);
		expect(p.mainWindow?.reportedAt).toBe(1_000_000);
		expect(p.insightsWindow?.pid).toBe(8);
		expect(p.insightsWindowOpen).toBe(true);
	});

	it("drops a stale insights-window part when the window is closed", async () => {
		const { sampler, events, setWindowOpen } = setup();
		setWindowOpen(true);
		sampler.start();
		await settle();
		sampler.acceptRendererPart("insights-window", {
			metrics: METRICS,
			report: REPORT,
		});
		setWindowOpen(false);
		sampler.sampleNow();
		expect(payload(events[0]).insightsWindow).toBeNull();
		// reopening must not resurrect the dropped part
		setWindowOpen(true);
		sampler.sampleNow();
		expect(payload(events[1]).insightsWindow).toBeNull();
	});

	it("ignores acceptRendererPart after stop() and clears held parts", async () => {
		const { sampler, events } = setup();
		sampler.start();
		await settle();
		sampler.acceptRendererPart("main-window", {
			metrics: METRICS,
			report: REPORT,
		});
		sampler.stop();
		sampler.acceptRendererPart("main-window", {
			metrics: METRICS,
			report: REPORT,
		});
		sampler.start();
		await settle();
		sampler.sampleNow();
		expect(payload(events[0]).mainWindow).toBeNull();
	});
});

describe("compositeCollector", () => {
	it("starts all and concatenates stop() spans", () => {
		const calls: string[] = [];
		const a = { start: () => calls.push("a"), stop: () => [] };
		const span = { kind: "x" } as never;
		const b = { start: () => calls.push("b"), stop: () => [span] };
		const c = compositeCollector(a, b);
		c.start();
		expect(calls).toEqual(["a", "b"]);
		expect(c.stop()).toEqual([span]);
	});
});

describe("compositeCollector isolation", () => {
	it("a throwing collector never stops the others from starting or stopping", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const calls: string[] = [];
		const span = { kind: "x" } as never;
		const bad = {
			start: () => {
				throw new Error("start boom");
			},
			stop: (): never[] => {
				throw new Error("stop boom");
			},
		};
		const good = {
			start: () => calls.push("start"),
			stop: () => {
				calls.push("stop");
				return [span];
			},
		};
		const c = compositeCollector(bad, good);
		expect(() => c.start()).not.toThrow();
		expect(c.stop()).toEqual([span]);
		expect(calls).toEqual(["start", "stop"]);
		expect(error).toHaveBeenCalledTimes(2);
		error.mockRestore();
	});
});

describe("samplerMonitorDetail", () => {
	it("maps a slow tick and a sampler error to sampler monitor details", () => {
		expect(samplerMonitorDetail({ event: "slow-tick", ms: 25 })).toEqual({
			source: "sampler",
			message: "slow tick 25 ms",
			ms: 25,
		});
		expect(
			samplerMonitorDetail({ event: "sampler-error", message: "boom" }),
		).toEqual({ source: "sampler", message: "boom" });
		expect(samplerMonitorDetail({ event: "sampler-error" })).toEqual({
			source: "sampler",
			message: "sampler-error",
		});
	});
});
