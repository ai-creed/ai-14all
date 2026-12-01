import type { IpcMain } from "electron";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { registerInsightsIpc } from "../../../electron/main/insights-ipc.js";
import type {
	MemoryStatusSnapshot,
	InsightsHost,
} from "../../../electron/main/services/insights-host.js";
import type {
	MemoryPoint,
	MemoryRunSummary,
	MemoryTerminalRow,
} from "../../../services/insights/memory/memory-queries.js";
import type {
	Finding,
	MemoryStatus,
} from "../../../services/insights/memory/rule-engine.js";
import type {
	InsightsMemoryFinding,
	InsightsMemoryPoint,
	InsightsMemoryRun,
	InsightsMemoryStatus,
	InsightsMemoryStatusSnapshot,
	InsightsMemoryTerminalRow,
} from "../../../shared/contracts/commands.js";

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;

function setup() {
	const handlers = new Map<string, IpcHandler>();
	const ipcMain = {
		handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
	} as unknown as Pick<IpcMain, "handle">;
	const ok = { ok: true, data: [] };
	const host = {
		deleteAll: vi.fn(),
		ackNotice: vi.fn(),
		isNoticePending: vi.fn(),
		query: vi.fn(),
		queryAppTime: vi.fn(),
		queryAppTimeSeries: vi.fn(),
		coverageAnchors: vi.fn(),
		memoryQuery: vi.fn().mockResolvedValue(ok),
		memoryAck: vi.fn().mockResolvedValue({ ok: true }),
		getMemoryStatus: vi.fn().mockReturnValue({ captureOn: true, status: null }),
	};
	registerInsightsIpc(
		ipcMain,
		host as unknown as Pick<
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
		vi.fn(),
	);
	return {
		host,
		ok,
		invoke: (channel: string, ...args: unknown[]) =>
			handlers.get(channel)!({}, ...args),
	};
}

const BAD = { ok: false, reason: "bad-request" };
const FINDING_ID = "mw_1201T1030_heap-trend_ab12";

describe("insights memory IPC", () => {
	it("forwards valid queries to the host", async () => {
		const { host, ok, invoke } = setup();
		await expect(invoke("insights:memoryRuns")).resolves.toEqual(ok);
		await invoke("insights:memorySeries", "run-1", "24h");
		await invoke("insights:memoryFindings", "run-1");
		await invoke("insights:memoryTypical", "run-1", [0, 1, 48]);
		expect(host.memoryQuery.mock.calls.map((c) => c[0])).toEqual([
			{ name: "memoryRuns" },
			{ name: "memorySeries", runId: "run-1", range: "24h" },
			{ name: "memoryFindings", runId: "run-1" },
			{ name: "memoryTypical", runId: "run-1", hours: [0, 1, 48] },
		]);
	});

	it("rejects a bad range, runId or hours without calling the host", async () => {
		const { host, invoke } = setup();
		await expect(
			invoke("insights:memorySeries", "run-1", "7d"),
		).resolves.toEqual(BAD);
		await expect(invoke("insights:memorySeries", "", "run")).resolves.toEqual(
			BAD,
		);
		await expect(
			invoke("insights:memoryFindings", "x".repeat(65)),
		).resolves.toEqual(BAD);
		await expect(invoke("insights:memoryFindings", 5)).resolves.toEqual(BAD);
		await expect(
			invoke("insights:memoryTypical", "run-1", [1.5]),
		).resolves.toEqual(BAD);
		await expect(
			invoke("insights:memoryTypical", "run-1", [Number.NaN]),
		).resolves.toEqual(BAD);
		await expect(
			invoke("insights:memoryTypical", "run-1", new Array(49).fill(1)),
		).resolves.toEqual(BAD);
		await expect(
			invoke("insights:memoryTypical", "run-1", "1"),
		).resolves.toEqual(BAD);
		expect(host.memoryQuery).not.toHaveBeenCalled();
	});

	it("acks a well-formed findingId and refuses a malformed one", async () => {
		const { host, invoke } = setup();
		await expect(invoke("insights:memoryAck", FINDING_ID)).resolves.toEqual({
			ok: true,
		});
		expect(host.memoryAck).toHaveBeenCalledWith(FINDING_ID);
		for (const bad of ["../x", "mw_1201T1030_heap-trend_ABCD", 7, undefined]) {
			await expect(invoke("insights:memoryAck", bad)).resolves.toEqual({
				ok: false,
			});
		}
		expect(host.memoryAck).toHaveBeenCalledTimes(1);
	});

	it("serves the status snapshot", () => {
		const { invoke } = setup();
		expect(invoke("insights:memoryStatus")).toEqual({
			captureOn: true,
			status: null,
		});
	});
});

describe("insights memory contract mirrors", () => {
	it("stay assignable both ways to the service types", () => {
		expectTypeOf<InsightsMemoryRun>().toEqualTypeOf<MemoryRunSummary>();
		expectTypeOf<InsightsMemoryPoint>().toEqualTypeOf<MemoryPoint>();
		expectTypeOf<InsightsMemoryTerminalRow>().toEqualTypeOf<MemoryTerminalRow>();
		expectTypeOf<InsightsMemoryFinding>().toEqualTypeOf<Finding>();
		expectTypeOf<InsightsMemoryStatus>().toEqualTypeOf<MemoryStatus>();
		expectTypeOf<InsightsMemoryStatusSnapshot>().toEqualTypeOf<MemoryStatusSnapshot>();
	});
});
