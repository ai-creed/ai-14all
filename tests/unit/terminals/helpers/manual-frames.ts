import { vi } from "vitest";
import type { FrameScheduler } from "../../../../src/features/terminals/logic/when-measured";

export type ManualFrames = FrameScheduler & {
	request: ReturnType<typeof vi.fn<(cb: () => void) => number>>;
	cancel: ReturnType<typeof vi.fn<(id: number) => void>>;
	/** Run every callback queued before this call; callbacks they queue wait for the next tick. */
	tick(): void;
	pending(): number;
};

export function makeManualFrames(): ManualFrames {
	let queue: Array<{ id: number; cb: () => void }> = [];
	let nextId = 1;
	return {
		request: vi.fn((cb: () => void) => {
			const id = nextId++;
			queue.push({ id, cb });
			return id;
		}),
		cancel: vi.fn((id: number) => {
			queue = queue.filter((q) => q.id !== id);
		}),
		tick() {
			const current = queue;
			queue = [];
			for (const q of current) q.cb();
		},
		pending: () => queue.length,
	};
}
