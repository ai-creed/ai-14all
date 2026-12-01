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

export interface MemorySamplerDeps {
	appRunId: string;
	produce(e: OutboxEvent): void;
	now?: () => number;
	intervalMs?: number;
	getAppMetrics(): ProcessMetric[];
	/** Main private bytes resolve async: the caller caches the last value. */
	getMainMemory(): AppMemory["main"];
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

	isCapturing(): boolean {
		return this.started;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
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
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.deps.powerMonitor.off("suspend", this.onSuspend);
		this.deps.powerMonitor.off("resume", this.onResume);
		this.held = { "main-window": null, "insights-window": null };
		return [];
	}

	sampleNow(): void {
		if (!this.started) return;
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
					main: this.deps.getMainMemory(),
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

/** Arms and disarms several collectors as one; stop() concatenates their spans. */
export function compositeCollector(
	...collectors: InsightsCollector[]
): InsightsCollector {
	return {
		start: () => {
			for (const c of collectors) c.start();
		},
		stop: () => collectors.flatMap((c) => c.stop()),
	};
}
