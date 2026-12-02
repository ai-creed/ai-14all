import { z } from "zod";

const int = () => z.number().int().nonnegative();

export const MEMORY_KINDS = [
	"app.memory",
	"app.memory.agg",
	"app.memory.footprint",
	"app.memory.window",
	"app.memory.suspend",
	"app.memory.resume",
	"app.memory.run-end",
] as const;

export const ProcessMetricPayload = z
	.object({
		pid: int(),
		type: z.string(),
		serviceName: z.string().nullable(),
		creationTime: int(),
		workingSetBytes: int(),
	})
	.strict();
export type ProcessMetric = z.infer<typeof ProcessMetricPayload>;

export const MainMirrorRecordPayload = z
	.object({
		sessionId: z.string(),
		rowsHeld: int(),
		cols: int(),
		altScreen: z.boolean(),
		live: z.boolean(),
		adopted: z.boolean(),
	})
	.strict();
export type MainMirrorRecord = z.infer<typeof MainMirrorRecordPayload>;

export const RendererEntryPayload = z
	.object({
		sessionId: z.string(),
		rowsHeld: int(),
		cols: int(),
		altScreen: z.boolean(),
		attached: z.boolean(),
		released: z.boolean(),
		processSessionId: z.string().nullable(),
		workspaceId: z.string().nullable(),
		worktreeId: z.string().nullable(),
		provider: z.string().nullable(),
		removed: z.boolean(),
	})
	.strict();
export type RendererEntry = z.infer<typeof RendererEntryPayload>;

export const RendererPartPayload = z
	.object({
		reportedAt: int(),
		pid: int(),
		privateBytes: int(),
		heapUsedBytes: int(),
		heapTotalBytes: int(),
		blinkAllocatedBytes: int(),
		blinkTotalBytes: int(),
		entries: z.array(RendererEntryPayload).nullable(),
		expected: z
			.array(
				z
					.object({
						terminalSessionId: z.string(),
						processSessionId: z.string(),
					})
					.strict(),
			)
			.nullable(),
	})
	.strict();
export type RendererPart = z.infer<typeof RendererPartPayload>;

export const AppMemoryPayload = z
	.object({
		v: z.literal(1),
		processes: z.array(ProcessMetricPayload),
		main: z
			.object({
				privateBytes: int(),
				heapUsed: int(),
				heapTotal: int(),
				external: int(),
				arrayBuffers: int(),
			})
			.strict(),
		mainMirrors: z.array(MainMirrorRecordPayload),
		expectedMainSessionIds: z.array(z.string()),
		duplicateMirrorIds: z.array(z.string()),
		mainWindow: RendererPartPayload.nullable(),
		insightsWindow: RendererPartPayload.nullable(),
		insightsWindowOpen: z.boolean(),
		rendererStale: z.boolean(),
		insightsWindowStale: z.boolean(),
	})
	.strict();
export type AppMemory = z.infer<typeof AppMemoryPayload>;

export const SERIES_KEYS = [
	"main",
	"renderer",
	"insightsWindow",
	"gpu",
	"helpers",
	"mainHeap",
	"rendererHeap",
] as const;
export type SeriesKey = (typeof SERIES_KEYS)[number];

export const StatPayload = z
	.object({
		first: z.number(),
		firstTs: int(),
		last: z.number(),
		lastTs: int(),
		min: z.number(),
		mean: z.number(),
		max: z.number(),
	})
	.strict();
export type Stat = z.infer<typeof StatPayload>;

const SeriesStatPayload = StatPayload.extend({
	count: int(),
	measured: z.boolean(),
}).strict();

export const TerminalAggPayload = z
	.object({
		sessionId: z.string(),
		side: z.enum(["renderer", "main"]),
		estFirst: int(),
		estFirstTs: int(),
		estLast: int(),
		estLastTs: int(),
		estMin: int(),
		estMean: z.number().nonnegative(),
		estMax: int(),
		rowsMax: int(),
		colsLast: int(),
		stateLast: z.enum(["live", "exited", "orphan"]),
		processSessionId: z.string().nullable(),
		workspaceId: z.string().nullable(),
		worktreeId: z.string().nullable(),
		provider: z.string().nullable(),
		samples: int(),
	})
	.strict();
export type TerminalAgg = z.infer<typeof TerminalAggPayload>;

export const AppMemoryAggPayload = z
	.object({
		v: z.literal(1),
		bucketStart: int(),
		bucketMs: z.literal(1_800_000),
		samples: int(),
		sampleTs: z.array(int()),
		series: z
			.object({
				main: SeriesStatPayload,
				renderer: SeriesStatPayload,
				insightsWindow: SeriesStatPayload,
				gpu: SeriesStatPayload,
				helpers: SeriesStatPayload,
				mainHeap: SeriesStatPayload,
				rendererHeap: SeriesStatPayload,
			})
			.strict(),
		totals: z
			.object({
				total: StatPayload,
				terminalsEst: StatPayload,
				notAttributed: StatPayload,
			})
			.strict(),
		terminals: z.array(TerminalAggPayload),
		rendererStaleSamples: int(),
	})
	.strict();
export type AppMemoryAgg = z.infer<typeof AppMemoryAggPayload>;

export const AppMemoryFootprintPayload = z
	.object({
		v: z.literal(1),
		results: z.array(
			z
				.object({
					pid: int(),
					type: z.string(),
					footprintBytes: int(),
					/** The measured process's creation time; absent on older rows. */
					creationTime: int().optional(),
				})
				.strict(),
		),
		failed: z.boolean(),
	})
	.strict();
export type AppMemoryFootprint = z.infer<typeof AppMemoryFootprintPayload>;

const WindowSidePayload = z
	.object({ heapUsedMin: int(), terminalsEstLast: int() })
	.strict();

export const AppMemoryWindowPayload = z
	.object({
		v: z.literal(1),
		windowIndex: int(),
		awakeStart: int(),
		awakeEnd: int(),
		tsStart: int(),
		tsEnd: int(),
		sampleTs: z.array(int()),
		lastSampleTs: int(),
		samples: int(),
		sampledMs: int(),
		partial: z.boolean(),
		main: WindowSidePayload,
		renderer: WindowSidePayload.nullable(),
		notAttributedMin: z.number().int(),
		ruleTotalMean: z.number().nonnegative(),
	})
	.strict();
export type AppMemoryWindow = z.infer<typeof AppMemoryWindowPayload>;

export const AppMemoryMarkerPayload = z.object({ v: z.literal(1) }).strict();
export type AppMemoryMarker = z.infer<typeof AppMemoryMarkerPayload>;
