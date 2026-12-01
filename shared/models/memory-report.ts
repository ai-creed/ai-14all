import { z } from "zod";

const int = () => z.number().int().nonnegative();

/** Mirrors `RendererEntryPayload` in services/insights/memory/memory-payloads.ts; shared/ must not import services/. */
const RendererEntrySchema = z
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

export const RendererMemoryReportSchema = z
	.object({
		entries: z.array(RendererEntrySchema).nullable(),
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
export type RendererMemoryReport = z.infer<typeof RendererMemoryReportSchema>;

export const RendererProcessMetricsSchema = z
	.object({
		pid: int(),
		privateBytes: int(),
		heapUsedBytes: int(),
		heapTotalBytes: int(),
		blinkAllocatedBytes: int(),
		blinkTotalBytes: int(),
	})
	.strict();
export type RendererProcessMetrics = z.infer<
	typeof RendererProcessMetricsSchema
>;
