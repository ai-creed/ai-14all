import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CloseGateWindow,
	createCloseGate,
} from "../../../electron/main/close-gate.js";
import {
	createQuitState,
	createUpdateQuitGuard,
	registerAppLifecycle,
	registerHideOnClose,
	registerMemoryRunEnd,
} from "../../../electron/main/lifecycle.js";
import {
	MemorySampler,
	type MemorySamplerDeps,
} from "../../../electron/main/services/memory-sampler.js";
import type { OutboxEvent } from "../../../services/insights/outbox.js";

describe("registerAppLifecycle", () => {
	it("disposes terminals when the main window closes", () => {
		let onMainWindowClosed: (() => void) | undefined;
		let onWillQuit: (() => void) | undefined;
		let onWindowAllClosed: (() => void) | undefined;
		const dispose = vi.fn();

		registerAppLifecycle({
			onMainWindowClosed: (listener) => {
				onMainWindowClosed = listener;
			},
			onWillQuit: (listener) => {
				onWillQuit = listener;
			},
			onWindowAllClosed: (listener) => {
				onWindowAllClosed = listener;
			},
			quit: vi.fn(),
			dispose,
		});
		onMainWindowClosed?.();

		expect(dispose).toHaveBeenCalledTimes(1);
		onWillQuit?.();
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(onWindowAllClosed).toBeTypeOf("function");
	});

	it("quits the app when all windows close on non-macOS", () => {
		let onWindowAllClosed: (() => void) | undefined;
		const quit = vi.fn();

		registerAppLifecycle({
			onMainWindowClosed: vi.fn(),
			onWillQuit: vi.fn(),
			onWindowAllClosed: (listener) => {
				onWindowAllClosed = listener;
			},
			quit,
			dispose: vi.fn(),
			platform: "linux",
		});
		onWindowAllClosed?.();

		expect(quit).toHaveBeenCalledTimes(1);
	});

	it("does not quit the app when all windows close on macOS", () => {
		let onWindowAllClosed: (() => void) | undefined;
		const quit = vi.fn();

		registerAppLifecycle({
			onMainWindowClosed: vi.fn(),
			onWillQuit: vi.fn(),
			onWindowAllClosed: (listener) => {
				onWindowAllClosed = listener;
			},
			quit,
			dispose: vi.fn(),
			platform: "darwin",
		});
		onWindowAllClosed?.();

		expect(quit).not.toHaveBeenCalled();
	});
});

type HideOnCloseHarness = {
	emitClose: () => { defaultPrevented: boolean };
	emitActivate: () => void;
	hide: ReturnType<typeof vi.fn>;
	show: ReturnType<typeof vi.fn>;
};

function wireHideOnClose(opts: {
	platform: string;
	isQuitting: () => boolean;
	isDestroyed?: () => boolean;
}): HideOnCloseHarness {
	let closeListener: ((event: { preventDefault(): void }) => void) | undefined;
	let activateListener: (() => void) | undefined;
	const hide = vi.fn();
	const show = vi.fn();

	registerHideOnClose({
		platform: opts.platform,
		isQuitting: opts.isQuitting,
		onClose: (listener) => {
			closeListener = listener;
		},
		onActivate: (listener) => {
			activateListener = listener;
		},
		hide,
		show,
		isDestroyed: opts.isDestroyed ?? (() => false),
	});

	return {
		emitClose: () => {
			let defaultPrevented = false;
			closeListener?.({
				preventDefault: () => {
					defaultPrevented = true;
				},
			});
			return { defaultPrevented };
		},
		emitActivate: () => activateListener?.(),
		hide,
		show,
	};
}

describe("registerHideOnClose", () => {
	it("hides the window instead of closing it on macOS when not quitting", () => {
		const h = wireHideOnClose({
			platform: "darwin",
			isQuitting: () => false,
		});
		const { defaultPrevented } = h.emitClose();
		expect(defaultPrevented).toBe(true);
		expect(h.hide).toHaveBeenCalledTimes(1);
	});

	it("shows the window again when the app is activated (Dock click)", () => {
		const h = wireHideOnClose({
			platform: "darwin",
			isQuitting: () => false,
		});
		h.emitClose();
		h.emitActivate();
		expect(h.show).toHaveBeenCalledTimes(1);
	});

	it("does not show a destroyed window on activate", () => {
		const h = wireHideOnClose({
			platform: "darwin",
			isQuitting: () => false,
			isDestroyed: () => true,
		});
		h.emitActivate();
		expect(h.show).not.toHaveBeenCalled();
	});

	it("allows the close (real destroy) when the app is quitting", () => {
		const h = wireHideOnClose({
			platform: "darwin",
			isQuitting: () => true,
		});
		const { defaultPrevented } = h.emitClose();
		expect(defaultPrevented).toBe(false);
		expect(h.hide).not.toHaveBeenCalled();
	});

	it("registers no hide/activate handlers off macOS", () => {
		const h = wireHideOnClose({
			platform: "linux",
			isQuitting: () => false,
		});
		expect(h.emitClose().defaultPrevented).toBe(false);
		h.emitActivate();
		expect(h.hide).not.toHaveBeenCalled();
		expect(h.show).not.toHaveBeenCalled();
	});
});

function wireQuitState() {
	let beforeQuit: (() => void) | undefined;
	let beforeQuitForUpdate: (() => void) | undefined;
	const state = createQuitState({
		onBeforeQuit: (listener) => {
			beforeQuit = listener;
		},
		onBeforeQuitForUpdate: (listener) => {
			beforeQuitForUpdate = listener;
		},
	});
	return {
		state,
		emitBeforeQuit: () => beforeQuit?.(),
		emitBeforeQuitForUpdate: () => beforeQuitForUpdate?.(),
	};
}

describe("createQuitState", () => {
	it("starts idle", () => {
		const { state } = wireQuitState();
		expect(state.isQuitting()).toBe(false);
		expect(state.isUpdateQuitArmed()).toBe(false);
	});

	it("flips quitting on before-quit without arming an update quit", () => {
		const { state, emitBeforeQuit } = wireQuitState();
		emitBeforeQuit();
		expect(state.isQuitting()).toBe(true);
		expect(state.isUpdateQuitArmed()).toBe(false);
	});

	it("flips quitting AND arms the update quit on before-quit-for-update", () => {
		const { state, emitBeforeQuitForUpdate } = wireQuitState();
		emitBeforeQuitForUpdate();
		expect(state.isQuitting()).toBe(true);
		expect(state.isUpdateQuitArmed()).toBe(true);
	});

	it("resetAbortedUpdateQuit clears quitting only when an update quit is armed", () => {
		const armed = wireQuitState();
		armed.emitBeforeQuitForUpdate();
		armed.state.resetAbortedUpdateQuit();
		expect(armed.state.isQuitting()).toBe(false);
		expect(armed.state.isUpdateQuitArmed()).toBe(true); // observer stays armed

		// A real quit's flag is not update-quit state — reset must not touch it.
		const real = wireQuitState();
		real.emitBeforeQuit();
		real.state.resetAbortedUpdateQuit();
		expect(real.state.isQuitting()).toBe(true);
	});

	it("markUpdateQuitResuming re-asserts quitting after a reset", () => {
		const { state, emitBeforeQuitForUpdate } = wireQuitState();
		emitBeforeQuitForUpdate();
		state.resetAbortedUpdateQuit();
		state.markUpdateQuitResuming();
		expect(state.isQuitting()).toBe(true);
	});
});

describe("createUpdateQuitGuard", () => {
	it("exposes the quit state's armed flag", () => {
		const { state, emitBeforeQuitForUpdate } = wireQuitState();
		const guard = createUpdateQuitGuard(state, () => {});
		expect(guard.isUpdateQuitArmed()).toBe(false);
		emitBeforeQuitForUpdate();
		expect(guard.isUpdateQuitArmed()).toBe(true);
	});

	it("resume marks quitting BEFORE closing the window, so the close passes hide-on-close", () => {
		const { state, emitBeforeQuitForUpdate } = wireQuitState();
		emitBeforeQuitForUpdate();
		state.resetAbortedUpdateQuit();
		let quittingWhenClosed: boolean | undefined;
		const guard = createUpdateQuitGuard(state, () => {
			quittingWhenClosed = state.isQuitting();
		});
		guard.resumeUpdateQuit();
		expect(quittingWhenClosed).toBe(true);
	});
});

// Models Electron's quit sequence (checked against the bundled Electron):
// app.quit() emits before-quit, then closes every window; a window whose
// `close` is prevented cancels the quit, and destroying it later emits
// window-all-closed, not will-quit. Only a quit whose window closes go
// through reaches will-quit.
function makeQuitHarness() {
	const app = new EventEmitter();
	let quitInProgress = false;
	let closeListener: ((event: { preventDefault(): void }) => void) | null =
		null;
	let destroyed = false;
	const window: CloseGateWindow = {
		on(_event, listener) {
			closeListener = listener;
			return window;
		},
		webContents: { send: vi.fn() },
		destroy() {
			destroyed = true;
			app.emit(quitInProgress ? "will-quit" : "window-all-closed");
		},
	};
	const quitState = createQuitState({
		onBeforeQuit: (l) => app.on("before-quit", l),
		onBeforeQuitForUpdate: () => {},
	});
	const closeGate = createCloseGate();
	closeGate.attach(window, { isQuitting: quitState.isQuitting });
	return {
		app,
		closeGate,
		isDestroyed: () => destroyed,
		quit() {
			quitInProgress = true;
			app.emit("before-quit");
			let prevented = false;
			closeListener?.({
				preventDefault: () => {
					prevented = true;
				},
			});
			if (prevented) quitInProgress = false;
			else window.destroy();
		},
	};
}

function makeSampler() {
	const events: OutboxEvent[] = [];
	const sampler = new MemorySampler({
		appRunId: "run1",
		produce: (event) => events.push(event),
		getAppMetrics: () => [],
		readMainPrivateBytes: async () => 1,
		getMainHeap: () => ({
			heapUsed: 1,
			heapTotal: 1,
			external: 1,
			arrayBuffers: 1,
		}),
		mirrorSources: () => ({
			service: [],
			catalog: [],
			liveSessionIds: new Set<string>(),
		}),
		insightsWindowOpen: () => false,
		powerMonitor:
			new EventEmitter() as unknown as MemorySamplerDeps["powerMonitor"],
		onMonitor: vi.fn(),
	});
	const kinds = (kind: string) =>
		events.filter((e) => e.observation.kind === kind).length;
	return { sampler, kinds };
}

const DIRTY = {
	workspaceId: "w",
	worktreeId: "t",
	relativePath: "a.ts",
	dirty: true,
};

describe("registerMemoryRunEnd", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps the run open when the close gate cancels the quit", async () => {
		const harness = makeQuitHarness();
		const { sampler, kinds } = makeSampler();
		registerMemoryRunEnd(harness.app, () => sampler.runEnd());
		sampler.start();
		await vi.advanceTimersByTimeAsync(0);
		harness.closeGate.setDirty(DIRTY);

		harness.quit();
		harness.closeGate.confirmClose({ proceed: false });

		expect(harness.isDestroyed()).toBe(false);
		expect(kinds("app.memory.run-end")).toBe(0);
		expect(sampler.isCapturing()).toBe(true);
		const before = kinds("app.memory");
		await vi.advanceTimersByTimeAsync(30_000);
		expect(kinds("app.memory")).toBe(before + 1);
	});

	it("ends the run once when the quit is committed", async () => {
		const harness = makeQuitHarness();
		const { sampler, kinds } = makeSampler();
		registerMemoryRunEnd(harness.app, () => sampler.runEnd());
		sampler.start();
		await vi.advanceTimersByTimeAsync(0);
		harness.closeGate.setDirty(DIRTY);
		harness.quit();
		harness.closeGate.confirmClose({ proceed: false });
		harness.closeGate.setDirty({ ...DIRTY, dirty: false });

		harness.quit();

		expect(harness.isDestroyed()).toBe(true);
		expect(kinds("app.memory.run-end")).toBe(1);
	});
});
