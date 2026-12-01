// Electron shell for the memory sampler: a consent-gated 30 s timer that
// assembles one app.memory observation per tick from injected sources, plus
// suspend/resume/run-end markers. Electron-free apart from the PowerMonitor type,
// so the unit test drives it with fake timers and a fake power monitor.
import type { AppSpan } from "../../../services/insights/app-focus/focus-core.js";
import {
	assembleMemorySample,
	markerObservation,
	type HeldRendererPart,
} from "../../../services/insights/memory/assemble-sample.js";
import {
	collectMainMirrors,
	type MirrorLike,
} from "../../../services/insights/memory/main-mirrors.js";
import type {
	AppMemory,
	ProcessMetric,
} from "../../../services/insights/memory/memory-payloads.js";
import type {
	RendererMemoryReport,
	RendererProcessMetrics,
} from "../../../shared/models/memory-report.js";
import type { ObservationInput } from "../../../services/insights/store/observations.js";
import type { OutboxEvent } from "../../../services/insights/outbox.js";
import type { MemoryMonitorDetail } from "../../../services/insights/worker-protocol.js";
import type { InsightsCollector } from "./insights-host.js";

export const MEMORY_SAMPLE_INTERVAL_MS = 30_000;
export const SLOW_TICK_MS = 20;

type MirrorEntry = { sessionId: string; mirror: MirrorLike };
type RendererKind = "main-window" | "insights-window";

export interface MemorySamplerMonitorDetail {
	event: "slow-tick" | "sampler-error";
	ms?: number;
	message?: string;
}

/** The warning-log `monitor` detail for a sampler health event. */
export function samplerMonitorDetail(
	detail: MemorySamplerMonitorDetail,
): MemoryMonitorDetail {
	if (detail.event === "slow-tick") {
		const ms = Math.round(detail.ms ?? 0);
		return { source: "sampler", message: `slow tick ${ms} ms`, ms };
	}
	return { source: "sampler", message: detail.message ?? detail.event };
}

export interface MemorySamplerDeps {
	appRunId: string;
	produce(e: OutboxEvent): void;
	now?: () => number;
	intervalMs?: number;
	getAppMetrics(): ProcessMetric[];
	/** Async private-bytes read (KB already converted to bytes). Owned by the sampler. */
	readMainPrivateBytes(): Promise<number>;
	/** Synchronous heap fields of the main process. */
	getMainHeap(): Omit<AppMemory["main"], "privateBytes">;
	mirrorSources(): {
		service: MirrorEntry[];
		catalog: MirrorEntry[];
		liveSessionIds: ReadonlySet<string>;
	};
	insightsWindowOpen(): boolean;
	powerMonitor: Pick<Electron.PowerMonitor, "on" | "off">;
	onMonitor(detail: MemorySamplerMonitorDetail): void;
}

export class MemorySampler implements InsightsCollector {
	private timer: ReturnType<typeof setInterval> | null = null;
	private started = false;
	private mainPrivateBytes: number | null = null;
	private refreshInFlight = false;
	private generation = 0;
	private held: Record<RendererKind, HeldRendererPart | null> = {
		"main-window": null,
		"insights-window": null,
	};

	private readonly onSuspend = () => this.marker("app.memory.suspend");
	private readonly onResume = () => this.marker("app.memory.resume");

	constructor(private readonly deps: MemorySamplerDeps) {}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	private emit(observation: ObservationInput): void {
		this.deps.produce({ eventId: observation.eventId, observation });
	}

	private marker(
		kind: "app.memory.suspend" | "app.memory.resume" | "app.memory.run-end",
	): void {
		try {
			this.emit(markerObservation(kind, this.now(), this.deps.appRunId));
		} catch (error) {
			this.reportError(error);
		}
	}

	private reportError(error: unknown): void {
		this.deps.onMonitor({
			event: "sampler-error",
			message: error instanceof Error ? error.message : String(error),
		});
	}

	/** Refreshes the cached main private bytes; a stale result after stop() is dropped. */
	private refreshMainPrivateBytes(): void {
		if (this.refreshInFlight) return;
		const generation = this.generation;
		const settle = (apply: () => void) => {
			if (generation !== this.generation) return;
			this.refreshInFlight = false;
			apply();
		};
		this.refreshInFlight = true;
		let read: Promise<number>;
		try {
			read = this.deps.readMainPrivateBytes();
		} catch (error) {
			settle(() => this.reportError(error));
			return;
		}
		read.then(
			(bytes) => settle(() => (this.mainPrivateBytes = bytes)),
			(error) => settle(() => this.reportError(error)),
		);
	}

	isCapturing(): boolean {
		return this.started;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		this.refreshMainPrivateBytes();
		this.deps.powerMonitor.on("suspend", this.onSuspend);
		this.deps.powerMonitor.on("resume", this.onResume);
		this.timer = setInterval(
			() => this.sampleNow(),
			this.deps.intervalMs ?? MEMORY_SAMPLE_INTERVAL_MS,
		);
		this.timer.unref?.();
	}

	stop(): AppSpan[] {
		if (!this.started) return [];
		this.started = false;
		this.generation++;
		this.refreshInFlight = false;
		this.mainPrivateBytes = null;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.deps.powerMonitor.off("suspend", this.onSuspend);
		this.deps.powerMonitor.off("resume", this.onResume);
		this.held = { "main-window": null, "insights-window": null };
		return [];
	}

	sampleNow(): void {
		if (!this.started) return;
		// Never emit 0 or a stale value: skip until the first read has resolved.
		if (this.mainPrivateBytes === null) {
			this.refreshMainPrivateBytes();
			return;
		}
		const t0 = performance.now();
		try {
			const ts = this.now();
			const insightsWindowOpen = this.deps.insightsWindowOpen();
			// A closed window's part is stale by definition: drop it so it is never persisted.
			if (!insightsWindowOpen) this.held["insights-window"] = null;
			this.emit(
				assembleMemorySample({
					ts,
					appRunId: this.deps.appRunId,
					processes: this.deps.getAppMetrics(),
					main: {
						privateBytes: this.mainPrivateBytes,
						...this.deps.getMainHeap(),
					},
					mirrors: collectMainMirrors(this.deps.mirrorSources()),
					mainWindow: this.held["main-window"],
					insightsWindow: insightsWindowOpen
						? this.held["insights-window"]
						: null,
					insightsWindowOpen,
				}),
			);
		} catch (error) {
			this.reportError(error);
			return;
		}
		this.refreshMainPrivateBytes();
		const ms = performance.now() - t0;
		if (ms > SLOW_TICK_MS) this.deps.onMonitor({ event: "slow-tick", ms });
	}

	acceptRendererPart(
		kind: RendererKind,
		part: { metrics: RendererProcessMetrics; report: RendererMemoryReport },
	): void {
		if (!this.started) return;
		this.held[kind] = {
			receivedAt: this.now(),
			metrics: part.metrics,
			report: part.report,
		};
	}

	runEnd(): void {
		if (!this.started) return;
		this.marker("app.memory.run-end");
	}
}

/**
 * Arms and disarms several collectors as one; stop() concatenates their spans.
 * Each collector is isolated, so one that throws cannot leave another running
 * after consent is withdrawn.
 */
export function compositeCollector(
	...collectors: InsightsCollector[]
): InsightsCollector {
	return {
		start: () => {
			for (const c of collectors) {
				try {
					c.start();
				} catch (error) {
					console.error("[insights] collector start failed:", error);
				}
			}
		},
		stop: () =>
			collectors.flatMap((c) => {
				try {
					return c.stop();
				} catch (error) {
					console.error("[insights] collector stop failed:", error);
					return [];
				}
			}),
	};
}
