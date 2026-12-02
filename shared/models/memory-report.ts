import { z } from "zod";

const int = () => z.number().int().nonnegative();

const MAX_ID_LENGTH = 128;
const MAX_PROVIDER_LENGTH = 64;
/** Mirrors the store's `isAbsolutePathLike` (services/insights/store/path-identity.ts). */
const ABS_PATH_RE = /^(\/|~|[A-Za-z]:[\\/]|\\\\)/;

/**
 * Main-side trust boundary: an id the store would refuse (path-like) or an
 * oversized one would make every insert of the sample throw, so it becomes
 * null here instead of reaching the outbox.
 */
function safeId(value: string | null, max = MAX_ID_LENGTH): string | null {
	if (value === null || value.length > max) return null;
	if (value.includes("/") || value.includes("\\")) return null;
	return ABS_PATH_RE.test(value) ? null : value;
}

const isSafeId = (value: string) => safeId(value) !== null;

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
	.strict()
	.transform((e) => ({
		...e,
		processSessionId: safeId(e.processSessionId),
		workspaceId: safeId(e.workspaceId),
		worktreeId: safeId(e.worktreeId),
		provider: safeId(e.provider, MAX_PROVIDER_LENGTH),
	}));

export const RendererMemoryReportSchema = z
	.object({
		entries: z
			.array(RendererEntrySchema)
			.transform((entries) => entries.filter((e) => isSafeId(e.sessionId)))
			.nullable(),
		expected: z
			.array(
				z
					.object({
						terminalSessionId: z.string(),
						processSessionId: z.string(),
					})
					.strict(),
			)
			.transform((expected) =>
				expected.filter(
					(x) => isSafeId(x.terminalSessionId) && isSafeId(x.processSessionId),
				),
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
