import type { WorktreeKeys } from "../cortex-index-service.js";

interface ChokidarWatcher {
	on(ev: string, cb: (p: string) => void): ChokidarWatcher;
	close(): void;
}

export interface CortexStoreWatcherOpts {
	chokidar: { watch(paths: string[], opts: unknown): ChokidarWatcher };
	debounceMs: number;
	onChange: (keys: WorktreeKeys) => void;
}

interface WatchState {
	close: () => void;
	timer: ReturnType<typeof setTimeout> | null;
	keys: WorktreeKeys;
}

/**
 * Follows cortex's own per-worktree store so reindexes we did not trigger
 * (agents calling `rehydrate_project` over MCP, the user running the CLI)
 * reach the mirror without an app-driven spawn. WAL mode means the main file's
 * mtime moves only on checkpoint, so the -wal sibling is watched too. Cortex
 * recreates the file on a full reindex (unlink + add), hence all three events
 * feed one debounced onChange.
 */
export class CortexStoreWatcher {
	private watchers = new Map<string, WatchState>();
	constructor(private readonly opts: CortexStoreWatcherOpts) {}

	watch(keys: WorktreeKeys, dbPath: string): void {
		if (this.watchers.has(keys.worktreePath)) return;
		const w = this.opts.chokidar.watch([dbPath, `${dbPath}-wal`], {
			ignoreInitial: true,
			persistent: true,
		});
		const state: WatchState = { close: () => w.close(), timer: null, keys };
		const onEvent = () => {
			if (state.timer) clearTimeout(state.timer);
			state.timer = setTimeout(() => {
				state.timer = null;
				this.opts.onChange(state.keys);
			}, this.opts.debounceMs);
		};
		w.on("add", onEvent).on("change", onEvent).on("unlink", onEvent);
		this.watchers.set(keys.worktreePath, state);
	}

	unwatch(keys: Pick<WorktreeKeys, "worktreePath">): void {
		const s = this.watchers.get(keys.worktreePath);
		if (!s) return;
		if (s.timer) clearTimeout(s.timer);
		s.close();
		this.watchers.delete(keys.worktreePath);
	}

	dispose(): void {
		for (const s of this.watchers.values()) {
			if (s.timer) clearTimeout(s.timer);
			s.close();
		}
		this.watchers.clear();
	}
}
