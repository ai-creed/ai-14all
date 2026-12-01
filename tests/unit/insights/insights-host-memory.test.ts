import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UtilityProcess } from "electron";
import { InsightsHost } from "../../../electron/main/services/insights-host.js";
import type {
	InsightsWorkerToMain,
	MainToInsightsWorker,
} from "../../../services/insights/worker-protocol.js";
import type { MemoryStatus } from "../../../services/insights/memory/rule-engine.js";

const dirs: string[] = [];
const ud = (): string => {
	const d = mkdtempSync(join(tmpdir(), "ihm-"));
	dirs.push(d);
	return d;
};
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type FakeProc = EventEmitter & {
	postMessage: ReturnType<typeof vi.fn>;
	kill: ReturnType<typeof vi.fn>;
};
function fakeProc(): FakeProc {
	const proc = new EventEmitter() as FakeProc;
	proc.postMessage = vi.fn();
	proc.kill = vi.fn();
	return proc;
}
const asProc = (p: FakeProc): UtilityProcess => p as unknown as UtilityProcess;

const STATUS = { level: "ok" } as unknown as MemoryStatus;

function setup(): {
	host: InsightsHost;
	proc: FakeProc;
	sent: Array<[string, unknown]>;
	posted: () => MainToInsightsWorker[];
	reply: (m: InsightsWorkerToMain) => void;
} {
	const proc = fakeProc();
	const sent: Array<[string, unknown]> = [];
	const host = new InsightsHost({
		userDataDir: ud(),
		whisperDbPath: null,
		pollIntervalMs: 3000,
		forkWorker: () => asProc(proc),
		send: (c, p) => sent.push([c, p]),
		loadNoticeShown: () => true,
		persistNoticeShown: () => {},
	});
	return {
		host,
		proc,
		sent,
		posted: () =>
			proc.postMessage.mock.calls.map((c) => c[0] as MainToInsightsWorker),
		reply: (m) => proc.emit("message", m),
	};
}

describe("InsightsHost memory surface", () => {
	it("config carries mode capture", () => {
		const { host, proc, posted } = setup();
		host.setEnabled(true);
		proc.emit("spawn");
		const cfg = posted().find((m) => m.kind === "config");
		expect(cfg).toMatchObject({ config: { mode: "capture" } });
	});

	it("correlates memory queries by m-<n> request id", async () => {
		const { host, proc, posted, reply } = setup();
		host.setEnabled(true);
		proc.emit("spawn");
		const p1 = host.memoryQuery({ name: "memoryRuns" });
		const p2 = host.memoryQuery({ name: "memoryFindings", runId: "r" });
		const qs = posted().filter((m) => m.kind === "query");
		expect(qs.map((q) => (q as { requestId: string }).requestId)).toEqual([
			"m-1",
			"m-2",
		]);
		reply({ kind: "memoryResult", requestId: "m-2", result: ["f"] });
		reply({ kind: "memoryResult", requestId: "m-1", result: ["r"] });
		await expect(p1).resolves.toEqual({ ok: true, data: ["r"] });
		await expect(p2).resolves.toEqual({ ok: true, data: ["f"] });
	});

	it("times out and fans queryError out to memory queries", async () => {
		vi.useFakeTimers();
		const { host, proc, reply } = setup();
		host.setEnabled(true);
		proc.emit("spawn");
		const slow = host.memoryQuery({ name: "memoryRuns" });
		vi.advanceTimersByTime(2000);
		await expect(slow).resolves.toEqual({ ok: false, reason: "timeout" });
		const bad = host.memoryQuery({ name: "memoryRuns" });
		reply({ kind: "queryError", requestId: "m-2", message: "x" } as never);
		await expect(bad).resolves.toEqual({ ok: false, reason: "query-failed" });
	});

	it("ack posts and resolves ok; without worker resolves not ok", async () => {
		const { host, proc, posted } = setup();
		await expect(host.memoryAck("f1")).resolves.toEqual({ ok: false });
		host.setEnabled(true);
		proc.emit("spawn");
		await expect(host.memoryAck("f1")).resolves.toEqual({ ok: true });
		expect(posted()).toContainEqual({ kind: "memoryAck", findingId: "f1" });
	});

	it("forwards monitor reports, seed passthrough; drops without worker", () => {
		const { host, proc, posted } = setup();
		const detail = { message: "m" } as never;
		host.reportMemoryMonitor(detail);
		host.setEnabled(true);
		proc.emit("spawn");
		expect(posted().some((m) => m.kind === "memoryMonitor")).toBe(false);
		host.reportMemoryMonitor(detail);
		host.seedMemoryFindingForTest();
		expect(posted()).toContainEqual({ kind: "memoryMonitor", detail });
		expect(posted()).toContainEqual({ kind: "memorySeedFindingForTest" });
	});

	it("stores and pushes status on memoryStatus and consent changes", () => {
		const { host, proc, sent, reply } = setup();
		expect(host.getMemoryStatus()).toEqual({ captureOn: false, status: null });
		host.setEnabled(true);
		expect(sent).toContainEqual([
			"insights:memoryStatus",
			{ captureOn: true, status: null },
		]);
		proc.emit("spawn");
		reply({ kind: "memoryStatus", status: STATUS });
		expect(host.getMemoryStatus()).toEqual({ captureOn: true, status: STATUS });
		expect(sent.at(-1)).toEqual([
			"insights:memoryStatus",
			{ captureOn: true, status: STATUS },
		]);
		host.setEnabled(false);
		expect(host.getMemoryStatus()).toEqual({ captureOn: false, status: null });
		expect(sent.at(-1)).toEqual([
			"insights:memoryStatus",
			{ captureOn: false, status: null },
		]);
	});

	it("clears and pushes the memory status when the worker re-fork gives up", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const procs: FakeProc[] = [];
		const sent: Array<[string, unknown]> = [];
		const host = new InsightsHost({
			userDataDir: ud(),
			whisperDbPath: null,
			pollIntervalMs: 3000,
			forkWorker: () => {
				const p = fakeProc();
				procs.push(p);
				return asProc(p);
			},
			send: (c, p) => sent.push([c, p]),
			loadNoticeShown: () => true,
			persistNoticeShown: () => {},
		});
		host.setEnabled(true);
		procs[0]!.emit("spawn");
		procs[0]!.emit("message", { kind: "memoryStatus", status: STATUS });
		// Every worker from here on dies at boot without reporting in.
		for (let i = 0; i < 6; i++) procs.at(-1)!.emit("exit");
		expect(procs).toHaveLength(6);
		expect(host.getMemoryStatus()).toEqual({ captureOn: true, status: null });
		expect(sent.at(-1)).toEqual([
			"insights:memoryStatus",
			{ captureOn: true, status: null },
		]);
	});
});
