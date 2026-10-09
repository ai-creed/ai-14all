import { spawn } from "node:child_process";
import { join } from "node:path";
import {
	ingestCortexStore,
	type IngestResult,
} from "../ingest/cortex-store-to-mirror.js";
import {
	reconcileAvailability,
	type CodeNavEvent,
} from "./reconcile-availability.js";
import type {
	CortexIndexService,
	WorktreeKeys,
} from "../cortex-index-service.js";
import { codeNavLog } from "../log.js";
import type { ResolvedBinary } from "../../../services/plugins/binary-resolver.js";
import { adaptResolvedExec } from "../../../services/plugins/exec-resolved-binary.js";

export interface CortexRefreshDeps {
	cortexIndex: CortexIndexService;
	cortexCacheRoot: string;
	codeNavCacheRoot: string;
	emit(event: CodeNavEvent, payload: Record<string, unknown>): void;
	toast(msg: string): void;
	/** Source of truth: pluginConfig.get("cortex").enabled. False -> no re-index. */
	isCortexEnabled: () => boolean;
	/**
	 * Same resolver the cortex plugin probe uses (installPath override,
	 * login-shell PATH, Homebrew fallbacks). null -> not installed.
	 */
	resolveBinary: () => Promise<ResolvedBinary | null>;
}

// How long a resolved (or not-found) binary is trusted before re-probing.
// resolveBinary spawns an interactive login shell, so it must not run on every
// 500 ms save burst; a change to the plugin's installPath takes effect within
// this window, and an ENOENT on spawn drops the memo immediately.
const BINARY_MEMO_MS = 5 * 60_000;

export class CortexRefreshController {
	private running = new Map<string, Promise<void>>();
	private binaryMemo: { binary: ResolvedBinary | null; at: number } | null =
		null;
	constructor(private readonly d: CortexRefreshDeps) {}

	private async resolveBinaryMemoized(): Promise<ResolvedBinary | null> {
		const now = Date.now();
		if (this.binaryMemo && now - this.binaryMemo.at < BINARY_MEMO_MS)
			return this.binaryMemo.binary;
		const binary = await this.d.resolveBinary();
		this.binaryMemo = { binary, at: now };
		return binary;
	}

	async refresh(
		keys: WorktreeKeys,
		ids: { workspaceId: string; worktreeId: string },
		changedFiles?: string[],
	): Promise<void> {
		// Disabled cortex does no background re-index — gates both the IPC refresh
		// handler and the watcher's onBatch (which calls refresh.refresh).
		if (!this.d.isCortexEnabled()) return;
		const k = `${keys.repoKey}/${keys.worktreeKey}`;
		const existing = this.running.get(k);
		if (existing) return existing;
		const run = this.doRefresh(keys, ids, changedFiles).finally(() =>
			this.running.delete(k),
		);
		this.running.set(k, run);
		return run;
	}

	private reconcileDeps() {
		return {
			codeNavCacheRoot: this.d.codeNavCacheRoot,
			cortexIndex: this.d.cortexIndex,
			emit: this.d.emit,
		};
	}

	private async doRefresh(
		keys: WorktreeKeys,
		ids: { workspaceId: string; worktreeId: string },
		_changedFiles?: string[],
	): Promise<void> {
		const binary = await this.resolveBinaryMemoized();
		if (!binary) {
			codeNavLog("refresh.not-installed", { worktree: keys.worktreePath });
			reconcileAvailability(this.reconcileDeps(), keys, ids, {
				unavailable: true,
				reason: "no-store",
			});
			return;
		}
		// Hygiene re-index: `rehydrate <worktreePath>`. On ai-cortex >= 0.13 this
		// (re)writes the per-worktree `.db` we ingest.
		const exec = adaptResolvedExec(binary.command, [
			...binary.prefixArgs,
			"rehydrate",
			keys.worktreePath,
		]);
		codeNavLog("refresh.spawn", {
			command: exec.command,
			args: exec.args,
			worktree: keys.worktreePath,
		});
		let notInstalled = false;
		try {
			await new Promise<void>((resolve, reject) => {
				const child = spawn(exec.command, exec.args, {
					stdio: ["ignore", "pipe", "pipe"],
					// Keep the CLI on the same cache directory we read sidecars and
					// stores from (cortex honors AI_CORTEX_CACHE_HOME), so an overridden
					// AI14ALL_CORTEX_CACHE_ROOT (e2e) never writes into the real cache.
					env: { ...process.env, AI_CORTEX_CACHE_HOME: this.d.cortexCacheRoot },
				});
				let stderr = "";
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				child.on("error", (err: NodeJS.ErrnoException) => {
					if (err.code === "ENOENT") {
						// ai-cortex not installed / not on PATH: a capability the user
						// does not have, not a hard error. Route to the disable path and
						// forget the memoized path so the next refresh re-resolves.
						this.binaryMemo = null;
						notInstalled = true;
						resolve();
					} else {
						reject(err);
					}
				});
				child.on("exit", (code) => {
					codeNavLog("refresh.exit", { code, stderr: stderr.slice(0, 500) });
					if (code === 0) resolve();
					else reject(new Error(stderr || `exit ${code ?? "?"}`));
				});
			});
		} catch (err) {
			this.d.toast(`Code-nav index refresh failed: ${(err as Error).message}`);
			throw err;
		}

		if (notInstalled) {
			reconcileAvailability(this.reconcileDeps(), keys, ids, {
				unavailable: true,
				reason: "no-store",
			});
			return;
		}

		this.ingestExisting(keys, ids);
	}

	/** Ingest whatever cortex has already written (no CLI spawn) and reconcile. */
	ingestExisting(
		keys: WorktreeKeys,
		ids: { workspaceId: string; worktreeId: string },
	): IngestResult {
		const cortexDbPath = join(
			this.d.cortexCacheRoot,
			keys.repoKey,
			`${keys.worktreeKey}.db`,
		);
		const mirrorPath = this.d.cortexIndex.dbPathForKeys(
			keys.repoKey,
			keys.worktreeKey,
		);
		const result = ingestCortexStore(cortexDbPath, mirrorPath);
		codeNavLog("ingest", { worktree: keys.worktreePath, result });
		reconcileAvailability(this.reconcileDeps(), keys, ids, result);
		return result;
	}
}
