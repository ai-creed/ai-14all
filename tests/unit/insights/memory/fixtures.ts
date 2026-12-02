import type {
	AppMemory,
	MainMirrorRecord,
	RendererPart,
} from "../../../../services/insights/memory/memory-payloads.js";

export function mirrorRecord(
	overrides: Partial<MainMirrorRecord> = {},
): MainMirrorRecord {
	return {
		sessionId: "term-1",
		rowsHeld: 100,
		cols: 80,
		altScreen: false,
		live: true,
		adopted: false,
		...overrides,
	};
}

export function rendererPartFixture(
	overrides: Partial<RendererPart> = {},
): RendererPart {
	return {
		reportedAt: 1_000_000,
		pid: 200,
		privateBytes: 300_000_000,
		heapUsedBytes: 100_000_000,
		heapTotalBytes: 150_000_000,
		blinkAllocatedBytes: 20_000_000,
		blinkTotalBytes: 30_000_000,
		entries: [
			{
				sessionId: "term-1",
				rowsHeld: 100,
				cols: 80,
				altScreen: false,
				attached: true,
				released: false,
				processSessionId: "proc-1",
				workspaceId: "ws-1",
				worktreeId: "wt-1",
				provider: "claude",
				removed: false,
			},
		],
		expected: [{ terminalSessionId: "term-1", processSessionId: "proc-1" }],
		...overrides,
	};
}

export function sampleFixture(overrides: Partial<AppMemory> = {}): AppMemory {
	return {
		v: 1,
		processes: [
			{
				pid: 100,
				type: "Browser",
				serviceName: null,
				creationTime: 1_000,
				workingSetBytes: 200_000_000,
			},
			{
				pid: 200,
				type: "Tab",
				serviceName: null,
				creationTime: 2_000,
				workingSetBytes: 320_000_000,
			},
		],
		main: {
			privateBytes: 150_000_000,
			heapUsed: 60_000_000,
			heapTotal: 90_000_000,
			external: 5_000_000,
			arrayBuffers: 1_000_000,
		},
		mainMirrors: [mirrorRecord()],
		expectedMainSessionIds: ["term-1"],
		duplicateMirrorIds: [],
		mainWindow: rendererPartFixture(),
		insightsWindow: null,
		insightsWindowOpen: false,
		rendererStale: false,
		insightsWindowStale: false,
		...overrides,
	};
}
