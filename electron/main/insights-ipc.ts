import type { IpcMain } from "electron";
import { isInsightsCaptureEnabled } from "../../shared/models/persisted-workspace-state.js";
import type { PersistedSettingsV1 } from "../../shared/models/persisted-settings.js";
import type { SettingsService } from "../../services/settings/settings-service.js";
import {
	INSIGHTS_TEST_CHANNEL,
	INSIGHTS_TEST_SIGNALS,
	isInsightsTestSeamEnabled,
	type InsightsTestSignal,
} from "../../shared/models/insights-test-seam.js";
import {
	RendererMemoryReportSchema,
	RendererProcessMetricsSchema,
	type RendererMemoryReport,
	type RendererProcessMetrics,
} from "../../shared/models/memory-report.js";
import type { InsightsHost } from "./services/insights-host.js";

export interface InsightsTestSeam {
	signal(
		type: InsightsTestSignal,
		arg: { atMs?: number; idleSeconds: number },
	): void;
	/**
	 * Arm a one-shot crash that fires immediately before the next producer post,
	 * so the next span is deterministically unacked and must arrive via the real
	 * `exit` handler's re-fork + outbox replay.
	 */
	crashWorker(): void;
	/**
	 * Kill the USAGE worker without marking the stop intentional, so the real
	 * `exit` handler runs its re-fork. Lets an e2e prove dashboard recovery
	 * after a worker death instead of only unit-testing the host.
	 */
	crashUsageWorker(): void;
	/**
	 * Take one main memory sample now. No-op while the sampler is stopped, and
	 * produces nothing until its async private-bytes read has resolved once.
	 */
	memorySample(): void;
	/** Insert one deterministic memory finding for e2e rendering. */
	seedMemoryFinding(): void;
}

// Registers the three renderer-facing insights IPC handlers.
//
// insights:setEnabled deliberately routes through the `setInsightsEnabled`
// closure (see makeSetInsightsEnabled) rather than calling host.setEnabled
// directly: the renderer boolean is a REQUEST to persist the sub-setting, from
// which effective consent is then DERIVED server-side (§7.2 master kill). The
// raw boolean must never reach the host, or a renderer could force capture on
// while global telemetry is opted out.
// Coerce a renderer-supplied range to a trusted { fromMs, toMs } of finite
// numbers. The value crosses the IPC boundary untyped, so any non-finite field
// (missing, string, NaN, Infinity) collapses to 0 rather than reaching the
// worker's SQL bind params.
function normalizeRange(range: unknown): { fromMs: number; toMs: number } {
	const r = (range ?? {}) as { fromMs?: unknown; toMs?: unknown };
	const num = (v: unknown): number =>
		typeof v === "number" && Number.isFinite(v) ? v : 0;
	return { fromMs: num(r.fromMs), toMs: num(r.toMs) };
}

const MEMORY_RUN_ID_MAX = 64;
const MEMORY_HOURS_MAX = 48;
const MEMORY_RANGES = new Set(["1h", "24h", "run"]);
// Mirrors rule-engine findingId(): mw_<MMDD>T<HHMM>_<rule>_<4 hex>.
const MEMORY_FINDING_ID = /^mw_\d{4}T\d{4}_[a-z-]+_[0-9a-f]{4}$/;
const BAD_REQUEST = { ok: false, reason: "bad-request" } as const;

function isRunId(v: unknown): v is string {
	return typeof v === "string" && v.length > 0 && v.length <= MEMORY_RUN_ID_MAX;
}

function isHours(v: unknown): v is number[] {
	return (
		Array.isArray(v) &&
		v.length <= MEMORY_HOURS_MAX &&
		v.every((h) => Number.isInteger(h) && h >= 0)
	);
}

export type MemoryReportSenderKind = "main-window" | "insights-window";

// Memory report wiring. `classifySender` maps an IPC sender's webContents id to
// a known app window; anything else (devtools, destroyed windows) is dropped.
export interface InsightsMemoryIpcOptions {
	classifySender(id: number): MemoryReportSenderKind | null;
	isCapturing(): boolean;
	accept(
		kind: MemoryReportSenderKind,
		part: { metrics: RendererProcessMetrics; report: RendererMemoryReport },
	): void;
	openMemory(): { target: "overlay" | "window" };
}

export function registerInsightsIpc(
	ipcMain: Pick<IpcMain, "handle">,
	host: Pick<
		InsightsHost,
		| "deleteAll"
		| "ackNotice"
		| "isNoticePending"
		| "query"
		| "queryAppTime"
		| "queryAppTimeSeries"
		| "coverageAnchors"
		| "memoryQuery"
		| "memoryAck"
		| "getMemoryStatus"
	>,
	setInsightsEnabled: (enabled: boolean) => void | Promise<void>,
	testSeam?: { seam: InsightsTestSeam; env: { AI14ALL_E2E?: string } },
	// Detached-window lifecycle (Task 14, design spec §2 decision 4): open()
	// creates/focuses the singleton BrowserWindow; close(true) closes it AND
	// signals the main window to reopen the overlay (reattach). Optional so
	// every existing caller/test that constructs registerInsightsIpc without
	// window support keeps compiling unchanged.
	openInsightsWindow?: () => void,
	closeInsightsWindow?: (reattach: boolean) => void,
	memory?: InsightsMemoryIpcOptions,
): void {
	ipcMain.handle("insights:setEnabled", async (_event, enabled: unknown) => {
		await setInsightsEnabled(Boolean(enabled));
	});
	ipcMain.handle("insights:deleteAll", async () => {
		await host.deleteAll();
	});
	ipcMain.handle("insights:noticeAck", () => {
		host.ackNotice();
	});
	// Pull-on-mount recovery: the renderer asks whether the one-time first-capture
	// notice is still pending, so a shell that mounted AFTER the boot-time push
	// (which reaches no listener) can recover it. See InsightsHost.isNoticePending.
	ipcMain.handle("insights:noticePending", () => host.isNoticePending());
	// Typed read contract (spec §10.4 getWhisperRuns): the renderer-facing entry
	// point to the correlated worker query. The range is renderer-supplied, so it
	// is normalized before reaching the host/worker.
	ipcMain.handle("insights:query", (_event, range: unknown) =>
		host.query(normalizeRange(range)),
	);
	ipcMain.handle("insights:queryAppTime", (_event, range: unknown) =>
		host.queryAppTime(normalizeRange(range)),
	);
	// Series edges are renderer-supplied and validated IN THE HOST (§4.1
	// bad-request) — pass through untouched so validation lives in one place.
	ipcMain.handle("insights:queryAppTimeSeries", (_event, edges: unknown) =>
		host.queryAppTimeSeries(edges as number[]),
	);
	ipcMain.handle("insights:coverageAnchors", () => host.coverageAnchors());

	// Detached window (design spec §2 decision 4): opened/closed only by main,
	// never `window.open()` from the renderer. reattach() closes the window
	// AND asks main to reopen the overlay (see notifyMain in insights-window.ts);
	// an OS-driven close notifies main too, but with reattach: false, so the
	// overlay is deliberately NOT reopened (decision 3).
	ipcMain.handle("insights:openWindow", () => {
		openInsightsWindow?.();
	});
	ipcMain.handle("insights:reattach", () => {
		closeInsightsWindow?.(true);
	});

	// Memory reads and ack need only the host (capture-off reads are served by
	// the read-only worker), so they register regardless of `memory`.
	ipcMain.handle("insights:memoryRuns", () =>
		host.memoryQuery({ name: "memoryRuns" }),
	);
	ipcMain.handle(
		"insights:memorySeries",
		async (_event, runId: unknown, range: unknown) =>
			isRunId(runId) && typeof range === "string" && MEMORY_RANGES.has(range)
				? host.memoryQuery({
						name: "memorySeries",
						runId,
						range: range as "1h" | "24h" | "run",
					})
				: BAD_REQUEST,
	);
	ipcMain.handle("insights:memoryFindings", async (_event, runId: unknown) =>
		isRunId(runId)
			? host.memoryQuery({ name: "memoryFindings", runId })
			: BAD_REQUEST,
	);
	ipcMain.handle(
		"insights:memoryTypical",
		async (_event, runId: unknown, hours: unknown) =>
			isRunId(runId) && isHours(hours)
				? host.memoryQuery({ name: "memoryTypical", runId, hours })
				: BAD_REQUEST,
	);
	ipcMain.handle("insights:memoryAck", async (_event, findingId: unknown) =>
		typeof findingId === "string" && MEMORY_FINDING_ID.test(findingId)
			? host.memoryAck(findingId)
			: { ok: false },
	);
	ipcMain.handle("insights:memoryStatus", () => host.getMemoryStatus());

	if (memory) {
		// Fire-and-forget report: every rejection path is a silent drop. Order
		// matters: consent first (capture off => nothing is read), then sender
		// identity, then strict schema validation of both halves.
		ipcMain.handle(
			"insights:reportRendererMemory",
			(event, payload: unknown) => {
				if (!memory.isCapturing()) return;
				const kind = memory.classifySender(event.sender.id);
				if (!kind) return;
				const p = (payload ?? {}) as { metrics?: unknown; report?: unknown };
				const metrics = RendererProcessMetricsSchema.safeParse(p.metrics);
				const report = RendererMemoryReportSchema.safeParse(p.report);
				if (!metrics.success || !report.success) return;
				memory.accept(kind, {
					metrics: metrics.data,
					report:
						kind === "insights-window"
							? { entries: null, expected: null }
							: report.data,
				});
			},
		);
		ipcMain.handle("insights:openMemory", () => memory.openMemory());
	}

	// Test seam: registered ONLY under the E2E flag, and then it accepts only the
	// enumerated signals — anything else is rejected without touching the
	// collector (spec §4 security contract).
	if (!testSeam || !isInsightsTestSeamEnabled(testSeam.env)) return;
	const allowed = new Set<string>(INSIGHTS_TEST_SIGNALS);
	ipcMain.handle(INSIGHTS_TEST_CHANNEL, (_event, payload: unknown) => {
		const p = (payload ?? {}) as {
			type?: unknown;
			atMs?: unknown;
			idleSeconds?: unknown;
		};
		const type = typeof p.type === "string" ? p.type : "";
		if (type === "crashWorker") {
			testSeam.seam.crashWorker();
			return { ok: true };
		}
		if (type === "crashUsageWorker") {
			testSeam.seam.crashUsageWorker();
			return { ok: true };
		}
		if (type === "memorySample") {
			testSeam.seam.memorySample();
			return { ok: true };
		}
		if (type === "seedMemoryFinding") {
			testSeam.seam.seedMemoryFinding();
			return { ok: true };
		}
		if (!allowed.has(type)) return { ok: false, error: "unsupported_signal" };
		const num = (v: unknown): number | undefined =>
			typeof v === "number" && Number.isFinite(v) ? v : undefined;
		testSeam.seam.signal(type as InsightsTestSignal, {
			atMs: num(p.atMs),
			idleSeconds: num(p.idleSeconds) ?? 0,
		});
		return { ok: true };
	});
}

// Derives effective insights-capture consent (global telemetry AND the insights
// sub-toggle) from persisted settings and applies it to the host. Called at
// startup and on every settings:write so the master kill (§7.2) is enforced
// server-side, never from a renderer-supplied boolean.
export function applyInsightsConsent(
	host: Pick<InsightsHost, "setEnabled">,
	settings: PersistedSettingsV1,
): void {
	host.setEnabled(isInsightsCaptureEnabled(settings.usageTelemetry));
}

// The persist-then-derive closure the insights:setEnabled handler uses: persist
// the requested sub-setting, then derive effective consent from the WRITTEN
// settings — never the raw renderer boolean. Exported so the master-kill test
// exercises this exact function rather than a local copy.
export function makeSetInsightsEnabled(
	settingsService: Pick<SettingsService, "writeState">,
	host: Pick<InsightsHost, "setEnabled">,
): (enabled: boolean) => Promise<void> {
	return async (enabled) => {
		const next = await settingsService.writeState({
			usageTelemetry: { insights: { enabled } },
		});
		applyInsightsConsent(host, next);
	};
}
