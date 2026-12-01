import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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
import type { AppSpan } from "../../../services/insights/app-focus/focus-core.js";

const dirs: string[] = [];
const ud = (): string => {
	const d = mkdtempSync(join(tmpdir(), "ihr-"));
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
const postedTo = (p: FakeProc): MainToInsightsWorker[] =>
	p.postMessage.mock.calls.map((c) => c[0] as MainToInsightsWorker);
const reply = (p: FakeProc, m: InsightsWorkerToMain): void => {
	p.emit("message", m);
};

const STATUS = { level: "ok" } as unknown as MemoryStatus;
const IDLE_MS = 30_000;

// A disable with a finalizing uptime span drains instead of killing at once,
// which opens the window where the capture worker is alive but consent is off.
const draining = {
	start(): void {},
	stop(): AppSpan[] {
		return [{ kind: "app.uptime", startMs: 0, endMs: 100, reason: "disabled" }];
	},
};

// Every fork hands out a fresh fake, recorded in order.
function setup(opts: { drain?: boolean } = {}): {
	host: InsightsHost;
	procs: FakeProc[];
	events: string[];
	sent: Array<[string, unknown]>;
	userDataDir: string;
} {
	const procs: FakeProc[] = [];
	const events: string[] = [];
	const sent: Array<[string, unknown]> = [];
	const userDataDir = ud();
	const host = new InsightsHost({
		userDataDir,
		whisperDbPath: null,
		pollIntervalMs: 3000,
		collector: opts.drain ? draining : undefined,
		forkWorker: () => {
			const p = fakeProc();
			const n = procs.push(p);
			events.push(`fork-${n}`);
			p.kill.mockImplementation(() => events.push(`kill-${n}`));
			return asProc(p);
		},
		send: (c, p) => sent.push([c, p]),
		loadNoticeShown: () => true,
		persistNoticeShown: () => {},
	});
	return { host, procs, events, sent, userDataDir };
}

describe("InsightsHost read-only worker", () => {
	it("forks a read-only worker for a memory read while capture is off", async () => {
		const { host, procs } = setup();
		const p = host.memoryQuery({ name: "memoryRuns" });
		expect(procs).toHaveLength(1);
		const read = procs[0];
		read.emit("spawn");
		const cfg = postedTo(read).find((m) => m.kind === "config");
		expect(cfg).toMatchObject({ config: { mode: "read-only" } });
		const q = postedTo(read).find((m) => m.kind === "query") as {
			requestId: string;
		};
		reply(read, {
			kind: "memoryResult",
			requestId: q.requestId,
			result: ["r"],
		});
		await expect(p).resolves.toEqual({ ok: true, data: ["r"] });
	});

	it("reuses the read worker within 30 s and kills it after 30 s idle", async () => {
		vi.useFakeTimers();
		const { host, procs } = setup();
		const p1 = host.memoryQuery({ name: "memoryRuns" });
		const read = procs[0];
		read.emit("spawn");
		reply(read, { kind: "memoryResult", requestId: "m-1", result: [] });
		await p1;
		vi.advanceTimersByTime(IDLE_MS - 1);
		const p2 = host.memoryQuery({ name: "memoryFindings", runId: "r" });
		expect(procs).toHaveLength(1);
		reply(read, { kind: "memoryResult", requestId: "m-2", result: [] });
		await p2;
		// The idle timer restarted at the second query.
		vi.advanceTimersByTime(IDLE_MS - 1);
		expect(read.kill).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(read.kill).toHaveBeenCalledTimes(1);
		// A deliberate kill is not an error, even when its exit arrives.
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		read.emit("exit");
		expect(error).not.toHaveBeenCalled();
		// The next read forks a fresh one.
		void host.memoryQuery({ name: "memoryRuns" });
		expect(procs).toHaveLength(2);
	});

	it("never re-forks a read worker that exits; the next query forks again", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { host, procs } = setup();
		void host.memoryQuery({ name: "memoryRuns" });
		procs[0].emit("spawn");
		procs[0].emit("exit");
		expect(procs).toHaveLength(1);
		// An unexpected exit is logged once, never silent.
		expect(error).toHaveBeenCalledTimes(1);
		void host.memoryQuery({ name: "memoryRuns" });
		expect(procs).toHaveLength(2);
	});

	it("settles in-flight read-worker queries as busy when it exits", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { host, procs } = setup();
		const p = host.memoryQuery({ name: "memoryRuns" });
		procs[0].emit("spawn");
		procs[0].emit("exit");
		await expect(p).resolves.toEqual({ ok: false, reason: "busy" });
	});

	it("enable kills the read worker before forking the capture worker", async () => {
		const { host, procs, events } = setup();
		const p = host.memoryQuery({ name: "memoryRuns" });
		procs[0].emit("spawn");
		host.setEnabled(true);
		expect(events).toEqual(["fork-1", "kill-1", "fork-2"]);
		await expect(p).resolves.toEqual({ ok: false, reason: "busy" });
		// Memory reads now go to the capture worker.
		const capture = procs[1];
		capture.emit("spawn");
		const cfg = postedTo(capture).find((m) => m.kind === "config");
		expect(cfg).toMatchObject({ config: { mode: "capture" } });
		void host.memoryQuery({ name: "memoryRuns" });
		expect(postedTo(capture).some((m) => m.kind === "query")).toBe(true);
		expect(procs).toHaveLength(2);
	});

	it("only a memory result or error from the read worker is acted on", async () => {
		const { host, procs, sent } = setup();
		void host.memoryQuery({ name: "memoryRuns" });
		const read = procs[0];
		read.emit("spawn");
		const before = sent.length;
		reply(read, { kind: "memoryStatus", status: STATUS });
		expect(sent).toHaveLength(before);
		expect(host.getMemoryStatus()).toEqual({ captureOn: false, status: null });
		const bad = host.memoryQuery({ name: "memoryRuns" });
		reply(read, {
			kind: "queryError",
			requestId: "m-2",
			message: "x",
		} as never);
		await expect(bad).resolves.toEqual({ ok: false, reason: "query-failed" });
	});

	it("delete-all kills a live read worker before rm and truncates the warning log", async () => {
		const { host, procs, userDataDir } = setup();
		const logsDir = join(userDataDir, "logs");
		mkdirSync(logsDir, { recursive: true });
		writeFileSync(join(logsDir, "memory-warnings.jsonl"), '{"x":1}\n');
		const insightsDir = join(userDataDir, "insights");
		mkdirSync(insightsDir, { recursive: true });
		writeFileSync(join(insightsDir, "insights.db"), "db");
		void host.memoryQuery({ name: "memoryRuns" });
		const read = procs[0];
		read.emit("spawn");
		// The store must still exist when the read worker is killed.
		let storeAtKill: boolean | null = null;
		read.kill.mockImplementation(() => {
			storeAtKill = existsSync(insightsDir);
		});
		await host.deleteAll();
		expect(read.kill).toHaveBeenCalledTimes(1);
		expect(storeAtKill).toBe(true);
		expect(existsSync(insightsDir)).toBe(false);
		expect(readFileSync(join(logsDir, "memory-warnings.jsonl"), "utf8")).toBe(
			"",
		);
		// Consent stayed off: no worker was restarted.
		expect(procs).toHaveLength(1);
	});

	it("memoryQuery is busy during a wipe and forks nothing", async () => {
		const { host, procs } = setup();
		host.setEnabled(true);
		const capture = procs[0];
		capture.emit("spawn");
		const wipe = host.deleteAll();
		await expect(host.memoryQuery({ name: "memoryRuns" })).resolves.toEqual({
			ok: false,
			reason: "busy",
		});
		expect(procs).toHaveLength(1);
		reply(capture, { kind: "storeClosed", requestId: "delete-all" });
		await wipe;
	});

	it("delete-all clears the memory status and pushes it at wipe start", async () => {
		const { host, procs, sent } = setup();
		host.setEnabled(true);
		const capture = procs[0];
		capture.emit("spawn");
		reply(capture, { kind: "memoryStatus", status: STATUS });
		const wipe = host.deleteAll();
		expect(host.getMemoryStatus()).toEqual({ captureOn: true, status: null });
		expect(sent.at(-1)).toEqual([
			"insights:memoryStatus",
			{ captureOn: true, status: null },
		]);
		reply(capture, { kind: "storeClosed", requestId: "delete-all" });
		await wipe;
	});

	it("ignores a memoryStatus posted during a wipe, before storeClosed", async () => {
		const { host, procs, sent } = setup();
		host.setEnabled(true);
		const capture = procs[0];
		capture.emit("spawn");
		reply(capture, { kind: "memoryStatus", status: STATUS });
		const wipe = host.deleteAll();
		const before = sent.length;
		reply(capture, { kind: "memoryStatus", status: STATUS });
		expect(host.getMemoryStatus().status).toBeNull();
		expect(sent).toHaveLength(before);
		reply(capture, { kind: "storeClosed", requestId: "delete-all" });
		await wipe;
		expect(host.getMemoryStatus().status).toBeNull();
	});

	it("drops a memoryStatus arriving while consent is off", () => {
		const { host, procs, sent } = setup({ drain: true });
		host.setEnabled(true);
		const capture = procs[0];
		capture.emit("spawn");
		host.setEnabled(false);
		const before = sent.length;
		// The capture worker may still be draining; its report is stale.
		reply(capture, { kind: "memoryStatus", status: STATUS });
		expect(sent).toHaveLength(before);
		expect(host.getMemoryStatus()).toEqual({ captureOn: false, status: null });
	});

	it("memoryAck is refused while consent is off, even with a worker draining", async () => {
		const { host, procs } = setup({ drain: true });
		host.setEnabled(true);
		procs[0].emit("spawn");
		host.setEnabled(false);
		await expect(host.memoryAck("f1")).resolves.toEqual({ ok: false });
		expect(postedTo(procs[0]).some((m) => m.kind === "memoryAck")).toBe(false);
	});

	it("ignores a late memoryResult after the query timed out", async () => {
		vi.useFakeTimers();
		const { host, procs } = setup();
		const p = host.memoryQuery({ name: "memoryRuns" });
		const read = procs[0];
		read.emit("spawn");
		vi.advanceTimersByTime(2000);
		await expect(p).resolves.toEqual({ ok: false, reason: "timeout" });
		const next = host.memoryQuery({ name: "memoryRuns" });
		reply(read, { kind: "memoryResult", requestId: "m-1", result: ["late"] });
		reply(read, { kind: "memoryResult", requestId: "m-2", result: ["fresh"] });
		await expect(next).resolves.toEqual({ ok: true, data: ["fresh"] });
	});
});
