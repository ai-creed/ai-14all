import { z } from "zod";
import { ReviewedFileMarkSchema } from "./reviewed-file";

export const RestorePreferenceSchema = z.enum([
	"prompt",
	"alwaysRestore",
	"alwaysStartClean",
]);

export const PersistedProcessSessionSchema = z.object({
	id: z.string(),
	origin: z.enum(["adHoc", "preset"]),
	presetId: z.string().nullable(),
	label: z.string(),
	command: z.string().nullable(),
	pinned: z.boolean(),
	terminalSessionId: z.string().nullable().optional().default(null),
	resumeCommand: z.string().nullable().optional().default(null),
});

/**
 * Persisted shape for a worktree session. Must NOT include
 * `treeExpandedPaths` — expand state is intentionally memory-only and
 * resets on app restart. See
 * docs/superpowers/specs/2026-04-16-worktree-file-tree-design.md §4.6.
 */
export const PersistedWorktreeSessionSchema = z.object({
	worktreeId: z.string(),
	title: z.string().optional().default(""),
	note: z.string(),
	reviewMode: z.enum(["files", "changes", "commits"]),
	filesPaneMode: z.enum(["files", "symbols"]).optional().default("files"),
	viewerMode: z.enum(["file", "diff", "commit"]),
	selectedFilePath: z.string().nullable(),
	selectedChangedFilePath: z.string().nullable(),
	selectedCommitSha: z.string().nullable().optional().default(null),
	selectedCommitFilePath: z.string().nullable().optional().default(null),
	activeProcessSessionId: z.string().nullable(),
	// Optional key with NO default: absence is the migration signal — a snapshot
	// written before this feature has these undefined, so hydration resets it to
	// single + one kept shell (see workspace-state restorePersistedSession).
	// Stored loosely as string; hydration narrows to LayoutId.
	terminalLayoutId: z.string().optional(),
	slotProcessIds: z.array(z.string().nullable()).optional(),
	reviewSidebarWidth: z
		.number()
		.int()
		.min(120)
		.max(800)
		.optional()
		.default(280),
	reviewedFiles: z.array(ReviewedFileMarkSchema).optional().default([]),
	reviewOverviewExpanded: z.boolean().optional().default(false),
	nextAdHocNumber: z.number().int().min(1),
	processSessions: z.array(PersistedProcessSessionSchema),
});

export const WorkspaceSnapshotSchema = z.object({
	repositoryPath: z.string(),
	repoId: z.string().nullable().optional().default(null),
	selectedWorktreeId: z.string().nullable(),
	topBandCollapsed: z.boolean().optional(),
	commandPresets: z.array(
		z.object({
			id: z.string(),
			label: z.string(),
			command: z.string(),
			target: z.enum(["pinned", "throwaway"]).optional().default("pinned"),
		}),
	),
	worktreeSessions: z.array(PersistedWorktreeSessionSchema),
});

export const PersistedSavedWorkspaceSchema = z.object({
	workspaceId: z.string(),
	repositoryPath: z.string(),
	repoId: z.string().nullable().optional().default(null),
	snapshot: WorkspaceSnapshotSchema,
});

export const PersistedWorkspaceStateV1Schema = z.object({
	version: z.literal(1),
	restorePreference: RestorePreferenceSchema,
	snapshot: WorkspaceSnapshotSchema.nullable(),
});

export const InsightsSettingsSchema = z.object({
	enabled: z.boolean().default(true),
	noticeShown: z.boolean().default(false),
});
export const UsageTelemetrySettingsSchema = z.object({
	enabled: z.boolean().default(true),
	includeUntracked: z.boolean().default(false),
	chipRange: z.enum(["week", "month"]).default("week"),
	codexLimitAlerts: z.boolean().default(true),
	insights: InsightsSettingsSchema.default({
		enabled: true,
		noticeShown: false,
	}),
});

export const PersistedWorkspaceStateV2Schema = z.object({
	version: z.literal(2),
	restorePreference: RestorePreferenceSchema,
	activeWorkspaceId: z.string().nullable(),
	workspaceOrder: z.array(z.string()),
	workspaces: z.array(PersistedSavedWorkspaceSchema),
	// Optional (no default) so existing snapshots round-trip unchanged; the main
	// process seeds defaults at read time.
	usageTelemetry: UsageTelemetrySettingsSchema.optional(),
});

export const PersistedWorkspaceStateSchema = z.discriminatedUnion("version", [
	PersistedWorkspaceStateV1Schema,
	PersistedWorkspaceStateV2Schema,
]);

export type UsageTelemetrySettings = z.infer<
	typeof UsageTelemetrySettingsSchema
>;
export type RestorePreference = z.infer<typeof RestorePreferenceSchema>;
export type PersistedProcessSession = z.infer<
	typeof PersistedProcessSessionSchema
>;
export type PersistedWorktreeSession = z.infer<
	typeof PersistedWorktreeSessionSchema
>;
export type WorkspaceSnapshot = z.infer<typeof WorkspaceSnapshotSchema>;
export type PersistedSavedWorkspace = z.infer<
	typeof PersistedSavedWorkspaceSchema
>;
export type PersistedWorkspaceStateV1 = z.infer<
	typeof PersistedWorkspaceStateV1Schema
>;
export type PersistedWorkspaceStateV2 = z.infer<
	typeof PersistedWorkspaceStateV2Schema
>;
export type PersistedWorkspaceState =
	| PersistedWorkspaceStateV1
	| PersistedWorkspaceStateV2;

export const DEFAULT_PERSISTED_WORKSPACE_STATE: PersistedWorkspaceStateV2 = {
	version: 2,
	restorePreference: "prompt",
	activeWorkspaceId: null,
	workspaceOrder: [],
	workspaces: [],
};

// Effective insights-capture consent: global telemetry AND the insights sub-toggle (master kill).
export function isInsightsCaptureEnabled(t: UsageTelemetrySettings): boolean {
	return t.enabled && t.insights.enabled;
}
