import { ipcMain } from "electron";
import {
	FindCalleesSchema,
	FindCallersSchema,
	FindDefinitionsSchema,
	FindReferencesSchema,
	GetFileImportsSchema,
	GetWorktreeStatusSchema,
	ListFilesNavSchema,
	RefreshWorktreeSchema,
	SearchSymbolsSchema,
	UnwatchWorktreeSchema,
	WatchWorktreeSchema,
} from "../../../shared/contracts/commands.js";
import { ingestCortexStore } from "../ingest/cortex-store-to-mirror.js";
import { codeNavLog } from "../log.js";
import type {
	CortexIndexService,
	WorktreeKeys,
	WorktreeStatus,
} from "../cortex-index-service.js";
import {
	type CortexKeyResolver,
	CortexKeysNotFoundError,
} from "../cortex-key-resolver.js";
import type { WorkspaceRegistryService } from "../../../services/workspace/workspace-registry-service.js";
import type { WorktreeService } from "../../../services/worktrees/worktree-service.js";

type IdPair = { workspaceId: string; worktreeId: string };

const CORTEX_DISABLED_STATUS: WorktreeStatus = {
	available: false,
	ready: false,
	dirtyAtIndex: false,
	sourceFingerprint: null,
	sourceIndexedAt: null,
	reason: "cortex-disabled",
};

export interface CodeNavIpcDeps {
	workspaceRegistry: WorkspaceRegistryService;
	worktreeService: WorktreeService;
	cortexIndex: CortexIndexService;
	cortexKeyResolver: CortexKeyResolver;
	/** Source of truth: pluginConfig.get("cortex").enabled. False -> code-nav off. */
	isCortexEnabled: () => boolean;
	refreshController: {
		refresh(keys: WorktreeKeys, ids: IdPair, changed?: string[]): Promise<void>;
	};
	watcherController: {
		watch(keys: WorktreeKeys, ids: IdPair): void;
		unwatch(keys: WorktreeKeys): void;
	};
}

async function resolveKeys(
	deps: CodeNavIpcDeps,
	payload: IdPair,
): Promise<WorktreeKeys> {
	const repository = deps.workspaceRegistry.get(payload.workspaceId);
	const worktree = await deps.worktreeService.findWorktree(
		repository,
		payload.worktreeId,
	);
	const keys = await deps.cortexKeyResolver.resolve(worktree.path);
	if (!keys) {
		codeNavLog("keys.missing", { worktree: worktree.path });
		throw new CortexKeysNotFoundError(worktree.path);
	}
	return {
		worktreePath: worktree.path,
		repoKey: keys.repoKey,
		worktreeKey: keys.worktreeKey,
	};
}

export function registerCodeNavIpc(deps: CodeNavIpcDeps): () => void {
	ipcMain.handle("code-nav:findDefinitions", async (_e, raw: unknown) => {
		const p = FindDefinitionsSchema.parse(raw);
		if (!deps.isCortexEnabled()) return [];
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.findDefinitions(keys, {
			name: p.name,
			callerFile: p.callerFile,
			receiver: p.receiver,
			preferSameFile: p.preferSameFile,
		});
	});

	ipcMain.handle("code-nav:findCallees", async (_e, raw: unknown) => {
		const p = FindCalleesSchema.parse(raw);
		if (!deps.isCortexEnabled()) return [];
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.findCallees(keys, { fnId: p.fnId });
	});

	ipcMain.handle("code-nav:findCallers", async (_e, raw: unknown) => {
		const p = FindCallersSchema.parse(raw);
		if (!deps.isCortexEnabled()) return [];
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.findCallers(keys, { fnId: p.fnId });
	});

	ipcMain.handle("code-nav:findReferences", async (_e, raw: unknown) => {
		const p = FindReferencesSchema.parse(raw);
		if (!deps.isCortexEnabled()) return [];
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.findReferences(keys, { fnId: p.fnId });
	});

	ipcMain.handle("code-nav:searchSymbols", async (_e, raw: unknown) => {
		const p = SearchSymbolsSchema.parse(raw);
		if (!deps.isCortexEnabled()) return [];
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.searchSymbols(keys, {
			query: p.query,
			limit: p.limit,
		});
	});

	ipcMain.handle("code-nav:getFileImports", async (_e, raw: unknown) => {
		const p = GetFileImportsSchema.parse(raw);
		if (!deps.isCortexEnabled()) return [];
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.getFileImports(keys, { file: p.file });
	});

	ipcMain.handle("code-nav:getWorktreeStatus", async (_e, raw: unknown) => {
		const p = GetWorktreeStatusSchema.parse(raw);
		if (!deps.isCortexEnabled()) return CORTEX_DISABLED_STATUS;
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.getWorktreeStatus(keys);
	});

	ipcMain.handle("code-nav:listFiles", async (_e, raw: unknown) => {
		const p = ListFilesNavSchema.parse(raw);
		if (!deps.isCortexEnabled()) return [];
		const keys = await resolveKeys(deps, p);
		return deps.cortexIndex.listFiles(keys);
	});

	// NOT gated — watcher lifecycle must stay correct; the refresh no-op lives in CortexRefreshController.
	ipcMain.handle("code-nav:refreshWorktree", async (_e, raw: unknown) => {
		const p = RefreshWorktreeSchema.parse(raw);
		const keys = await resolveKeys(deps, p);
		await deps.refreshController.refresh(
			keys,
			{ workspaceId: p.workspaceId, worktreeId: p.worktreeId },
			p.changedFiles,
		);
	});

	ipcMain.handle("code-nav:watchWorktree", async (_e, raw: unknown) => {
		const p = WatchWorktreeSchema.parse(raw);
		const keys = await resolveKeys(deps, p);
		codeNavLog("watch", { worktree: keys.worktreePath });
		deps.watcherController.watch(keys, {
			workspaceId: p.workspaceId,
			worktreeId: p.worktreeId,
		});
	});

	ipcMain.handle("code-nav:unwatchWorktree", async (_e, raw: unknown) => {
		const p = UnwatchWorktreeSchema.parse(raw);
		const keys = await resolveKeys(deps, p);
		codeNavLog("unwatch", { worktree: keys.worktreePath });
		deps.watcherController.unwatch(keys);
	});

	// E2E-only: ingest a cortex JSON file into a code-nav SQLite mirror. This
	// lets Playwright seed a fixture without having to load better-sqlite3 in
	// the host node (which has a different ABI than Electron). Gated behind
	// the AI14ALL_E2E env so it is never registered in production builds.
	if (process.env.AI14ALL_E2E) {
		ipcMain.handle("code-nav:e2eIngest", async (_e, raw: unknown) => {
			const p = raw as { cortexDbPath: string; dbPath: string };
			return ingestCortexStore(p.cortexDbPath, p.dbPath);
		});
	}

	return () => {
		const channels = [
			"code-nav:findDefinitions",
			"code-nav:findCallees",
			"code-nav:findCallers",
			"code-nav:findReferences",
			"code-nav:searchSymbols",
			"code-nav:getFileImports",
			"code-nav:getWorktreeStatus",
			"code-nav:listFiles",
			"code-nav:refreshWorktree",
			"code-nav:watchWorktree",
			"code-nav:unwatchWorktree",
		];
		if (process.env.AI14ALL_E2E) channels.push("code-nav:e2eIngest");
		for (const ch of channels) {
			ipcMain.removeHandler(ch);
		}
	};
}
