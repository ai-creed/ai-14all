import { describe, expect, it, vi } from "vitest";
import { CortexStoreWatcher } from "../../../electron/code-nav/watch/cortex-store-watcher.js";

function makeFakeChokidar() {
	const handlers = new Map<string, Array<(p: string) => void>>();
	const close = vi.fn();
	const watchMock = vi.fn();
	const api = {
		emit(ev: string, p: string) {
			(handlers.get(ev) ?? []).forEach((h) => h(p));
		},
		watch(paths: unknown, opts: unknown) {
			watchMock(paths, opts);
			return api;
		},
		on(ev: string, cb: (p: string) => void) {
			const arr = handlers.get(ev) ?? [];
			arr.push(cb);
			handlers.set(ev, arr);
			return api;
		},
		close,
		watchMock,
	};
	return api;
}

const keys = { worktreePath: "/wt", repoKey: "repoA", worktreeKey: "wtA" };

describe("CortexStoreWatcher", () => {
	it("watches the .db and its -wal, debouncing unlink/add/change bursts into one onChange", async () => {
		vi.useFakeTimers();
		const onChange = vi.fn();
		const chokidar = makeFakeChokidar();
		const w = new CortexStoreWatcher({
			chokidar: chokidar as never,
			debounceMs: 300,
			onChange,
		});
		w.watch(keys, "/cache/repoA/wtA.db");
		expect(chokidar.watchMock).toHaveBeenCalledWith(
			["/cache/repoA/wtA.db", "/cache/repoA/wtA.db-wal"],
			expect.objectContaining({ ignoreInitial: true }),
		);
		chokidar.emit("unlink", "/cache/repoA/wtA.db");
		chokidar.emit("add", "/cache/repoA/wtA.db");
		chokidar.emit("change", "/cache/repoA/wtA.db-wal");
		await vi.advanceTimersByTimeAsync(299);
		expect(onChange).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2);
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith(keys);
		vi.useRealTimers();
	});

	it("is idempotent per worktree and unwatch closes + cancels a pending timer", async () => {
		vi.useFakeTimers();
		const onChange = vi.fn();
		const chokidar = makeFakeChokidar();
		const w = new CortexStoreWatcher({
			chokidar: chokidar as never,
			debounceMs: 100,
			onChange,
		});
		w.watch(keys, "/cache/repoA/wtA.db");
		w.watch(keys, "/cache/repoA/wtA.db");
		expect(chokidar.watchMock).toHaveBeenCalledTimes(1);
		chokidar.emit("change", "/cache/repoA/wtA.db");
		w.unwatch(keys);
		await vi.advanceTimersByTimeAsync(200);
		expect(onChange).not.toHaveBeenCalled();
		expect(chokidar.close).toHaveBeenCalledTimes(1);
		vi.useRealTimers();
	});
});
