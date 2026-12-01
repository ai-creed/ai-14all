import { act, fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalSession } from "../../../shared/models/terminal-session";

const {
	resizeMock,
	sendInputMock,
	onOutputMock,
	notifyBlurMock,
	logShellEventMock,
	getPathForFileMock,
	fitMock,
	viewportResetMock,
	xtermDisposeMock,
	xtermOnTitleChangeMock,
	xtermAttachCustomKeyEventHandlerMock,
	xtermClearMock,
	xtermFocusMock,
	xtermScrollToBottomMock,
	xtermScrollLinesMock,
	xtermBufferMock,
	searchFindNextMock,
	searchFindPreviousMock,
	searchClearDecorationsMock,
	searchOnDidChangeResultsMock,
	ensureSearchAddonMock,
	attachMock,
	detachMock,
	isCurrentMock,
	whenMeasuredMock,
	measureRuns,
	measureCancels,
	registryState,
	fakeTerm,
} = vi.hoisted(() => {
	const fitMock = vi.fn();
	const viewportResetMock = vi.fn();
	const xtermDisposeMock = vi.fn();
	const xtermOnTitleChangeMock = vi.fn(() => ({ dispose: vi.fn() }));
	const xtermAttachCustomKeyEventHandlerMock = vi.fn();
	const xtermClearMock = vi.fn();
	const xtermFocusMock = vi.fn();
	const xtermScrollToBottomMock = vi.fn();
	const xtermScrollLinesMock = vi.fn();
	const xtermBufferMock = {
		active: { viewportY: 100, baseY: 100, cursorY: 23 },
	};
	const searchFindNextMock = vi.fn();
	const searchFindPreviousMock = vi.fn();
	const searchClearDecorationsMock = vi.fn();
	const searchOnDidChangeResultsMock = vi.fn(() => ({ dispose: vi.fn() }));
	const searchAddon = {
		findNext: searchFindNextMock,
		findPrevious: searchFindPreviousMock,
		clearDecorations: searchClearDecorationsMock,
		onDidChangeResults: searchOnDidChangeResultsMock,
	};
	const ensureSearchAddonMock = vi.fn(() => searchAddon);
	const fakeTerm = {
		cols: 80,
		rows: 24,
		buffer: xtermBufferMock,
		options: {} as Record<string, unknown>,
		onTitleChange: xtermOnTitleChangeMock,
		attachCustomKeyEventHandler: xtermAttachCustomKeyEventHandlerMock,
		clear: xtermClearMock,
		focus: xtermFocusMock,
		scrollToBottom: xtermScrollToBottomMock,
		scrollLines: xtermScrollLinesMock,
		dispose: xtermDisposeMock,
		_core: {
			viewport: {
				reset: viewportResetMock,
				_ignoreNextScrollEvent: false,
			},
		},
	};
	const measureRuns: Array<() => void> = [];
	const measureCancels: Array<ReturnType<typeof vi.fn>> = [];
	const whenMeasuredMock = vi.fn((run: () => void) => {
		measureRuns.push(run);
		const cancel = vi.fn();
		measureCancels.push(cancel);
		return cancel;
	});
	const registryState: {
		lastTitle: string | null;
		chip: unknown;
		pleat: unknown;
		view: { chip: unknown; pleat: unknown };
	} = {
		lastTitle: null,
		chip: null,
		pleat: null,
		view: { chip: null, pleat: null },
	};
	const attachMock = vi.fn((sessionId: string, _container: HTMLElement) => ({
		token: Symbol(sessionId),
		sessionId,
		term: fakeTerm,
		fitAddon: { fit: fitMock },
		get lastTitle() {
			return registryState.lastTitle;
		},
		ensureSearchAddon: ensureSearchAddonMock,
		whenMeasured: whenMeasuredMock,
	}));
	return {
		resizeMock: vi.fn(() => Promise.resolve()),
		sendInputMock: vi.fn(() => Promise.resolve()),
		onOutputMock: vi.fn(() => vi.fn()),
		notifyBlurMock: vi.fn(() => Promise.resolve()),
		logShellEventMock: vi.fn(() => Promise.resolve()),
		getPathForFileMock: vi.fn<(file: unknown) => string>(),
		fitMock,
		viewportResetMock,
		xtermDisposeMock,
		xtermOnTitleChangeMock,
		xtermAttachCustomKeyEventHandlerMock,
		xtermClearMock,
		xtermFocusMock,
		xtermScrollToBottomMock,
		xtermScrollLinesMock,
		xtermBufferMock,
		searchFindNextMock,
		searchFindPreviousMock,
		searchClearDecorationsMock,
		searchOnDidChangeResultsMock,
		ensureSearchAddonMock,
		attachMock,
		detachMock: vi.fn(),
		isCurrentMock: vi.fn(() => true),
		whenMeasuredMock,
		measureRuns,
		measureCancels,
		registryState,
		fakeTerm,
	};
});

type ResizeObserverRecord = {
	callback: ResizeObserverCallback;
	observe: ReturnType<typeof vi.fn>;
	disconnect: ReturnType<typeof vi.fn>;
};

const resizeObserverRecords: ResizeObserverRecord[] = [];

class ResizeObserverMock {
	readonly callback: ResizeObserverCallback;
	readonly observe = vi.fn();
	readonly disconnect = vi.fn();

	constructor(callback: ResizeObserverCallback) {
		this.callback = callback;
		resizeObserverRecords.push(this);
	}
}

vi.mock("../../../src/lib/desktop-client", () => ({
	terminals: {
		sendInput: sendInputMock,
		resize: resizeMock,
		onOutput: onOutputMock,
		notifyBlur: notifyBlurMock,
	},
	diagnostics: {
		logShellEvent: logShellEventMock,
	},
	files: {
		getPathForFile: getPathForFileMock,
	},
}));

vi.mock("../../../src/features/terminals/logic/terminal-registry", () => ({
	TERMINAL_FONT_FAMILY: "AI14All Terminal Powerline",
	terminalRegistry: {
		attach: attachMock,
		detach: detachMock,
		isCurrent: isCurrentMock,
		// Stable snapshot per (chip, pleat), as the real registry guarantees.
		getWatch: () => {
			const view = registryState.view;
			if (
				view.chip === registryState.chip &&
				view.pleat === registryState.pleat
			) {
				return view;
			}
			registryState.view = {
				chip: registryState.chip,
				pleat: registryState.pleat,
			};
			return registryState.view;
		},
		subscribeWatch: () => () => {},
		readPleatBytes: () => "",
		dismissPleat: () => {},
	},
}));

import { TerminalPane } from "../../../src/features/terminals/components/TerminalPane";

function makeSession(
	overrides: Partial<TerminalSession> = {},
): TerminalSession {
	return {
		id: "term-1",
		workspaceId: "ws-1",
		worktreeId: "wt1",
		cwd: "/repo",
		status: "running",
		exitCode: null,
		...overrides,
	};
}

function renderPane(
	overrides: Partial<React.ComponentProps<typeof TerminalPane>> = {},
) {
	return render(
		<TerminalPane session={makeSession()} visible={true} {...overrides} />,
	);
}

function keyHandler() {
	return xtermAttachCustomKeyEventHandlerMock.mock.calls[0]?.[0] as
		| ((event: KeyboardEvent) => boolean)
		| undefined;
}

function runLatestMeasure() {
	const run = measureRuns[measureRuns.length - 1];
	expect(run).toBeTypeOf("function");
	act(() => run());
}

describe("TerminalPane", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		measureRuns.length = 0;
		measureCancels.length = 0;
		registryState.lastTitle = null;
		registryState.chip = null;
		registryState.pleat = null;
		fakeTerm.options = {};
		fakeTerm.cols = 80;
		fakeTerm.rows = 24;
		fakeTerm._core.viewport._ignoreNextScrollEvent = false;
		xtermBufferMock.active = { viewportY: 100, baseY: 100, cursorY: 23 };
		fitMock.mockReset();
		isCurrentMock.mockReturnValue(true);
		resizeMock.mockImplementation(() => Promise.resolve());
		sendInputMock.mockImplementation(() => Promise.resolve());
		xtermOnTitleChangeMock.mockImplementation(() => ({ dispose: vi.fn() }));
		searchOnDidChangeResultsMock.mockImplementation(() => ({
			dispose: vi.fn(),
		}));
		getPathForFileMock.mockReset();
		resizeObserverRecords.length = 0;
		vi.stubGlobal("ResizeObserver", ResizeObserverMock);
	});

	it("unmount detaches and never disposes the terminal", () => {
		const { unmount } = renderPane();
		expect(attachMock).toHaveBeenCalledTimes(1);
		const handle = attachMock.mock.results[0]?.value;

		unmount();

		expect(detachMock).toHaveBeenCalledTimes(1);
		expect(detachMock).toHaveBeenCalledWith(handle);
		expect(xtermDisposeMock).not.toHaveBeenCalled();
	});

	it("mount attaches; measured callback fits, resizes the PTY, then resyncs the viewport", () => {
		const { container } = renderPane();
		const viewport = container.querySelector(".shell-terminal-pane__viewport");
		expect(attachMock).toHaveBeenCalledWith("term-1", viewport);
		expect(whenMeasuredMock).toHaveBeenCalledTimes(1);
		expect(fitMock).not.toHaveBeenCalled();

		runLatestMeasure();

		expect(fitMock).toHaveBeenCalledTimes(1);
		expect(resizeMock).toHaveBeenCalledWith("term-1", 80, 24);
		expect(viewportResetMock).toHaveBeenCalledTimes(1);
		const fitOrder = fitMock.mock.invocationCallOrder[0];
		const resizeOrder = resizeMock.mock.invocationCallOrder[0];
		const resetOrder = viewportResetMock.mock.invocationCallOrder[0];
		expect(fitOrder).toBeLessThan(resizeOrder);
		expect(resizeOrder).toBeLessThan(resetOrder);
	});

	it("no PTY resize when the session is exited", () => {
		renderPane({ session: makeSession({ status: "exited", exitCode: 0 }) });

		runLatestMeasure();

		expect(fitMock).toHaveBeenCalledTimes(1);
		expect(resizeMock).not.toHaveBeenCalled();
		expect(viewportResetMock).toHaveBeenCalledTimes(1);
	});

	it("hide saves nothing and show calls whenMeasured again; no scrollLines call", () => {
		const session = makeSession();
		const { rerender } = render(
			<TerminalPane session={session} visible={true} />,
		);
		runLatestMeasure();
		xtermScrollLinesMock.mockClear();
		fitMock.mockClear();
		expect(whenMeasuredMock).toHaveBeenCalledTimes(1);

		rerender(<TerminalPane session={session} visible={false} />);
		// Output while hidden moves the buffer; nothing must be written back.
		xtermBufferMock.active = { viewportY: 40, baseY: 140, cursorY: 23 };
		expect(whenMeasuredMock).toHaveBeenCalledTimes(1);

		rerender(<TerminalPane session={session} visible={true} />);
		expect(whenMeasuredMock).toHaveBeenCalledTimes(2);
		runLatestMeasure();

		expect(fitMock).toHaveBeenCalledTimes(1);
		expect(xtermScrollLinesMock).not.toHaveBeenCalled();
	});

	it("hide before readiness cancels measurement", () => {
		const session = makeSession();
		const { rerender } = render(
			<TerminalPane session={session} visible={true} />,
		);
		expect(whenMeasuredMock).toHaveBeenCalledTimes(1);
		const cancel = measureCancels[0];
		const firstRun = measureRuns[0];

		rerender(<TerminalPane session={session} visible={false} />);
		expect(cancel).toHaveBeenCalledTimes(1);

		act(() => firstRun());
		expect(fitMock).not.toHaveBeenCalled();
		expect(resizeMock).not.toHaveBeenCalled();
		expect(viewportResetMock).not.toHaveBeenCalled();
		expect(xtermScrollLinesMock).not.toHaveBeenCalled();

		rerender(<TerminalPane session={session} visible={true} />);
		expect(whenMeasuredMock).toHaveBeenCalledTimes(2);
		runLatestMeasure();
		expect(fitMock).toHaveBeenCalledTimes(1);
		expect(resizeMock).toHaveBeenCalledWith("term-1", 80, 24);
		expect(viewportResetMock).toHaveBeenCalledTimes(1);
		expect(fitMock.mock.invocationCallOrder[0]).toBeLessThan(
			resizeMock.mock.invocationCallOrder[0],
		);
		expect(resizeMock.mock.invocationCallOrder[0]).toBeLessThan(
			viewportResetMock.mock.invocationCallOrder[0],
		);
	});

	it("mount while hidden does not start measurement", () => {
		const session = makeSession();
		const { rerender } = render(
			<TerminalPane session={session} visible={false} />,
		);
		expect(attachMock).toHaveBeenCalledTimes(1);
		expect(whenMeasuredMock).not.toHaveBeenCalled();

		rerender(<TerminalPane session={session} visible={true} />);
		expect(whenMeasuredMock).toHaveBeenCalledTimes(1);
	});

	it("starts at most one measurement poll per show", () => {
		const session = makeSession();
		const { rerender } = render(
			<TerminalPane session={session} visible={true} />,
		);
		rerender(<TerminalPane session={session} visible={true} fontSize={11} />);
		expect(whenMeasuredMock).toHaveBeenCalledTimes(1);
	});

	it("replays lastTitle on attach", () => {
		registryState.lastTitle = "codex";
		const onTitleChange = vi.fn();

		renderPane({ onTitleChange });

		expect(onTitleChange).toHaveBeenCalledWith("codex");
	});

	it("measured sets data-terminal-cols and data-terminal-rows on the pane root", () => {
		const { container } = renderPane();
		const root = container.querySelector(".shell-terminal-pane")!;
		expect(root.getAttribute("data-terminal-cols")).toBeNull();

		runLatestMeasure();

		expect(root.getAttribute("data-terminal-cols")).toBe("80");
		expect(root.getAttribute("data-terminal-rows")).toBe("24");
	});

	it("measured clears a stale scroll-ignore flag before the fit, so a fit-time write re-arms it", () => {
		renderPane();
		const viewport = fakeTerm._core.viewport;
		viewport._ignoreNextScrollEvent = true;
		const flagAtFit: boolean[] = [];
		fitMock.mockImplementation(() => {
			flagAtFit.push(viewport._ignoreNextScrollEvent);
			// A resize writes scrollTop on the visible element and arms the flag.
			viewport._ignoreNextScrollEvent = true;
		});

		runLatestMeasure();

		expect(flagAtFit).toEqual([false]);
		expect(viewport._ignoreNextScrollEvent).toBe(true);
		expect(viewportResetMock).toHaveBeenCalledTimes(1);
	});

	it("ResizeObserver fit refreshes data-terminal-cols and data-terminal-rows", () => {
		const { container } = renderPane();
		const root = container.querySelector(".shell-terminal-pane")!;
		runLatestMeasure();
		fitMock.mockImplementation(() => {
			fakeTerm.cols = 132;
			fakeTerm.rows = 41;
		});

		const observer = resizeObserverRecords[0];
		act(() => observer.callback([], observer as never));

		expect(root.getAttribute("data-terminal-cols")).toBe("132");
		expect(root.getAttribute("data-terminal-rows")).toBe("41");
	});

	it("fitSignal fit refreshes data-terminal-cols and data-terminal-rows", () => {
		const session = makeSession();
		const { container, rerender } = render(
			<TerminalPane session={session} visible={true} fitSignal={0} />,
		);
		const root = container.querySelector(".shell-terminal-pane")!;
		fitMock.mockImplementation(() => {
			fakeTerm.cols = 97;
			fakeTerm.rows = 33;
		});

		rerender(<TerminalPane session={session} visible={true} fitSignal={1} />);

		expect(root.getAttribute("data-terminal-cols")).toBe("97");
		expect(root.getAttribute("data-terminal-rows")).toBe("33");
	});

	it("font-size refit resizes the PTY and refreshes data-terminal-cols and data-terminal-rows", () => {
		const session = makeSession();
		const { container, rerender } = render(
			<TerminalPane session={session} visible={true} fontSize={12} />,
		);
		const root = container.querySelector(".shell-terminal-pane")!;
		runLatestMeasure();
		resizeMock.mockClear();
		fitMock.mockImplementation(() => {
			fakeTerm.cols = 101;
			fakeTerm.rows = 37;
		});

		rerender(<TerminalPane session={session} visible={true} fontSize={10} />);

		expect(fitMock).toHaveBeenCalled();
		expect(resizeMock).toHaveBeenCalledWith("term-1", 101, 37);
		expect(root.getAttribute("data-terminal-cols")).toBe("101");
		expect(root.getAttribute("data-terminal-rows")).toBe("37");
	});

	it("applies fontSize and theme to term.options on attach", () => {
		const theme = { background: "#000000" };
		const { container } = renderPane({ fontSize: 10, theme });

		expect(fakeTerm.options.fontSize).toBe(10);
		expect(fakeTerm.options.theme).toBe(theme);
		expect(
			container
				.querySelector(".shell-terminal-pane")!
				.getAttribute("data-terminal-font-size"),
		).toBe("10");
	});

	it("makes no terminals.onOutput subscription", () => {
		renderPane();
		expect(onOutputMock).not.toHaveBeenCalled();
	});

	it("makes no onData subscription of its own; the registry forwards keystrokes", () => {
		renderPane();
		expect(
			(fakeTerm as unknown as { onData?: unknown }).onData,
		).toBeUndefined();
	});

	it("stale handle: ResizeObserver, fitSignal and font effects do not fit or resize when isCurrent is false", () => {
		const session = makeSession();
		const { rerender } = render(
			<TerminalPane
				session={session}
				visible={true}
				fitSignal={0}
				fontSize={12}
			/>,
		);
		isCurrentMock.mockReturnValue(false);

		const observer = resizeObserverRecords[resizeObserverRecords.length - 1];
		observer.callback([], observer as never);
		rerender(
			<TerminalPane
				session={session}
				visible={true}
				fitSignal={1}
				fontSize={12}
			/>,
		);
		rerender(
			<TerminalPane
				session={session}
				visible={true}
				fitSignal={1}
				fontSize={10}
			/>,
		);
		runLatestMeasure();

		expect(fitMock).not.toHaveBeenCalled();
		expect(resizeMock).not.toHaveBeenCalled();
		expect(xtermScrollToBottomMock).not.toHaveBeenCalled();
		expect(viewportResetMock).not.toHaveBeenCalled();
	});

	it("unmount with find bar open clears search decorations", async () => {
		const { findByRole, unmount } = renderPane();
		act(() => {
			keyHandler()?.(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
		});
		await findByRole("textbox", { name: /find/i });
		searchClearDecorationsMock.mockClear();
		const resultsSub = searchOnDidChangeResultsMock.mock.results[0]?.value as {
			dispose: ReturnType<typeof vi.fn>;
		};

		unmount();

		expect(searchClearDecorationsMock).toHaveBeenCalledTimes(1);
		expect(resultsSub.dispose).toHaveBeenCalledTimes(1);
		expect(searchClearDecorationsMock.mock.invocationCallOrder[0]).toBeLessThan(
			detachMock.mock.invocationCallOrder[0],
		);
	});

	it("does not send resize events for a visible exited session", () => {
		const runningSession = makeSession();
		const exitedSession = makeSession({ status: "exited", exitCode: 0 });

		const { rerender } = render(
			<TerminalPane session={runningSession} visible={true} />,
		);

		expect(resizeObserverRecords).toHaveLength(1);
		const runningObserver = resizeObserverRecords[0];
		resizeMock.mockClear();

		rerender(<TerminalPane session={exitedSession} visible={true} />);
		expect(runningObserver.disconnect).toHaveBeenCalledTimes(1);
		expect(resizeObserverRecords).toHaveLength(2);
		const exitedObserver = resizeObserverRecords[1];
		exitedObserver.callback([], exitedObserver as never);

		expect(resizeMock).not.toHaveBeenCalled();
	});

	it("does not re-attach when only isLive flips for the same session", () => {
		const runningSession = makeSession();
		const exitedSession = makeSession({ status: "exited", exitCode: 0 });

		const { rerender } = render(
			<TerminalPane session={runningSession} visible={true} />,
		);
		expect(attachMock).toHaveBeenCalledTimes(1);

		rerender(<TerminalPane session={exitedSession} visible={true} />);

		expect(attachMock).toHaveBeenCalledTimes(1);
		expect(detachMock).not.toHaveBeenCalled();
	});

	it("forwards xterm title changes to the callback prop", () => {
		const onTitleChange = vi.fn();
		renderPane({ onTitleChange });

		const titleListener = (
			xtermOnTitleChangeMock.mock.calls as unknown[][]
		)[0]?.[0] as ((title: string) => void) | undefined;
		expect(typeof titleListener).toBe("function");
		titleListener?.("codex");

		expect(onTitleChange).toHaveBeenCalledWith("codex");
	});

	it("opens find bar on Cmd+F, runs findNext on typing, and closes on Escape", async () => {
		const { findByRole, queryByRole } = renderPane();

		let accepted: boolean | undefined;
		act(() => {
			accepted = keyHandler()?.(
				new KeyboardEvent("keydown", { key: "f", metaKey: true }),
			);
		});
		expect(accepted).toBe(false);

		const input = (await findByRole("textbox", {
			name: /find/i,
		})) as HTMLInputElement;

		fireEvent.change(input, { target: { value: "needle" } });

		expect(searchFindNextMock).toHaveBeenCalled();
		const [query, opts] =
			searchFindNextMock.mock.calls[searchFindNextMock.mock.calls.length - 1];
		expect(query).toBe("needle");
		expect(opts).toMatchObject({ caseSensitive: false });

		fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
		expect(searchFindPreviousMock).toHaveBeenCalled();

		fireEvent.keyDown(input, { key: "Escape" });
		expect(queryByRole("textbox", { name: /find/i })).toBeNull();
		expect(searchClearDecorationsMock).toHaveBeenCalled();
		expect(xtermFocusMock).toHaveBeenCalled();
	});

	it("does not load SearchAddon at startup; loads it lazily on first Cmd+F", () => {
		renderPane();
		expect(ensureSearchAddonMock).not.toHaveBeenCalled();

		act(() => {
			keyHandler()?.(new KeyboardEvent("keydown", { key: "f", metaKey: true }));
		});

		expect(ensureSearchAddonMock).toHaveBeenCalledTimes(1);
		expect(searchOnDidChangeResultsMock).toHaveBeenCalledTimes(1);
	});

	it("clears the xterm buffer on Cmd+K without sending shell input", () => {
		renderPane();
		const handler = keyHandler();
		expect(typeof handler).toBe("function");

		const accepted = handler?.(
			new KeyboardEvent("keydown", { key: "k", metaKey: true }),
		);

		expect(accepted).toBe(false);
		expect(xtermClearMock).toHaveBeenCalledTimes(1);
		expect(sendInputMock).not.toHaveBeenCalled();
	});

	it("does not clear the xterm buffer on Cmd+Shift+K", () => {
		renderPane();

		const accepted = keyHandler()?.(
			new KeyboardEvent("keydown", { key: "k", metaKey: true, shiftKey: true }),
		);

		expect(accepted).toBe(true);
		expect(xtermClearMock).not.toHaveBeenCalled();
	});

	it("sends \\n on Shift+Enter keydown and blocks xterm", () => {
		renderPane();

		const accepted = keyHandler()?.(
			new KeyboardEvent("keydown", { key: "Enter", shiftKey: true }),
		);

		expect(accepted).toBe(false);
		expect(sendInputMock).toHaveBeenCalledWith("term-1", "\n");
		expect(xtermClearMock).not.toHaveBeenCalled();
	});

	it("blocks xterm on Shift+Enter keypress without sending extra data", () => {
		renderPane();

		const accepted = keyHandler()?.(
			new KeyboardEvent("keypress", { key: "Enter", shiftKey: true }),
		);

		expect(accepted).toBe(false);
		expect(sendInputMock).not.toHaveBeenCalled();
	});

	it("does not intercept plain Enter", () => {
		renderPane();

		const accepted = keyHandler()?.(
			new KeyboardEvent("keydown", { key: "Enter" }),
		);

		expect(accepted).toBe(true);
		expect(sendInputMock).not.toHaveBeenCalled();
	});

	it("preserves cursor-anchored scroll after fit on container resize", () => {
		xtermBufferMock.active = { viewportY: 100, baseY: 100, cursorY: 23 };
		renderPane();

		fitMock.mockImplementation(() => {
			xtermBufferMock.active = { viewportY: 0, baseY: 110, cursorY: 23 };
		});

		const observer = resizeObserverRecords[0];
		observer.callback([], observer as never);

		expect(fitMock).toHaveBeenCalled();
		// newCursorAbsY=133, offset=23, target=110, delta=110
		expect(xtermScrollLinesMock).toHaveBeenCalledWith(110);
		expect(resizeMock).toHaveBeenCalledWith("term-1", 80, 24);
	});

	it("does not scroll to bottom after resize when user has scrolled up", () => {
		renderPane();

		xtermBufferMock.active = { viewportY: 50, baseY: 100, cursorY: 23 };

		const observer = resizeObserverRecords[0];
		observer.callback([], observer as never);

		expect(fitMock).toHaveBeenCalled();
		expect(xtermScrollToBottomMock).not.toHaveBeenCalled();
	});

	it("resolves file paths via webUtils getPathForFile and sends escaped path to PTY on drop", () => {
		const { container } = renderPane();

		const file = { name: "file.txt" };
		getPathForFileMock.mockImplementation((f) =>
			f === file ? "/Users/vu/my project/file.txt" : "",
		);

		const section = container.querySelector("section")!;
		const dropEvent = new Event("drop", { bubbles: true });
		Object.defineProperty(dropEvent, "dataTransfer", {
			value: { files: [file] },
		});
		section.dispatchEvent(dropEvent);

		expect(getPathForFileMock).toHaveBeenCalledWith(file);
		expect(sendInputMock).toHaveBeenCalledWith(
			"term-1",
			"/Users/vu/my\\ project/file.txt",
		);
	});

	it("sends multiple escaped file paths separated by spaces on multi-file drop", () => {
		const { container } = renderPane();

		const fileA = { name: "a.txt" };
		const fileB = { name: "b file.txt" };
		getPathForFileMock.mockImplementation((f) => {
			if (f === fileA) return "/Users/vu/a.txt";
			if (f === fileB) return "/Users/vu/b file.txt";
			return "";
		});

		const section = container.querySelector("section")!;
		const dropEvent = new Event("drop", { bubbles: true });
		Object.defineProperty(dropEvent, "dataTransfer", {
			value: { files: [fileA, fileB] },
		});
		section.dispatchEvent(dropEvent);

		expect(sendInputMock).toHaveBeenCalledWith(
			"term-1",
			"/Users/vu/a.txt /Users/vu/b\\ file.txt",
		);
	});

	it("does not send input on drop with no files", () => {
		const { container } = renderPane();

		const section = container.querySelector("section")!;
		const dropEvent = new Event("drop", { bubbles: true });
		Object.defineProperty(dropEvent, "dataTransfer", {
			value: { files: [] },
		});
		section.dispatchEvent(dropEvent);

		expect(sendInputMock).not.toHaveBeenCalled();
	});

	it("skips files when getPathForFile returns empty string", () => {
		const { container } = renderPane();

		const file = { name: "from-web.png" };
		getPathForFileMock.mockReturnValue("");

		const section = container.querySelector("section")!;
		const dropEvent = new Event("drop", { bubbles: true });
		Object.defineProperty(dropEvent, "dataTransfer", {
			value: { files: [file] },
		});
		section.dispatchEvent(dropEvent);

		expect(sendInputMock).not.toHaveBeenCalled();
	});

	it("logs mount and unmount with pane instance metadata", () => {
		const { unmount } = renderPane();

		expect(logShellEventMock).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "renderer-terminal-mounted",
				source: "renderer",
				data: expect.objectContaining({ terminalSessionId: "term-1" }),
			}),
		);

		unmount();
		expect(logShellEventMock).toHaveBeenCalledWith(
			expect.objectContaining({ event: "renderer-terminal-unmounted" }),
		);
	});

	it("re-fits and scrolls to bottom when fitSignal bumps", () => {
		const session = makeSession();
		const { rerender } = render(
			<TerminalPane session={session} visible={true} fitSignal={0} />,
		);

		rerender(<TerminalPane session={session} visible={true} fitSignal={1} />);

		expect(fitMock).toHaveBeenCalledTimes(1);
		expect(resizeMock).toHaveBeenCalled();
		expect(xtermScrollToBottomMock).toHaveBeenCalledTimes(1);
	});

	it("does not refit on mount for a non-zero initial fitSignal", () => {
		renderPane({ fitSignal: 3 });
		expect(xtermScrollToBottomMock).not.toHaveBeenCalled();
	});

	it("focuses the attached terminal when focused and visible", () => {
		renderPane({ focused: true });
		expect(xtermFocusMock).toHaveBeenCalled();
	});

	it("notifies blur when focus leaves the pane", () => {
		const { container } = renderPane();
		const section = container.querySelector(".shell-terminal-pane")!;
		const outside = document.createElement("button");
		document.body.appendChild(outside);

		fireEvent.blur(section, { relatedTarget: outside });

		expect(notifyBlurMock).toHaveBeenCalledWith("term-1");
	});

	it("reports typing focus for the pane section only", () => {
		const onTypingFocusChange = vi.fn();
		const { container } = renderPane({ onTypingFocusChange });
		const section = container.querySelector(".shell-terminal-pane")!;
		const sink = document.createElement("textarea");
		sink.className = "xterm-helper-textarea";
		section.querySelector(".shell-terminal-pane__viewport")!.appendChild(sink);

		fireEvent.focus(sink);
		expect(onTypingFocusChange).toHaveBeenLastCalledWith(true);

		const findInput = document.createElement("input");
		section.appendChild(findInput);
		onTypingFocusChange.mockClear();
		fireEvent.blur(sink, { relatedTarget: findInput });
		expect(onTypingFocusChange).not.toHaveBeenCalled();

		const outside = document.createElement("button");
		document.body.appendChild(outside);
		fireEvent.blur(findInput, { relatedTarget: outside });
		expect(onTypingFocusChange).toHaveBeenLastCalledWith(false);
	});

	it("renders the phone-watch chip and marks the pane while the registry reports a watch", () => {
		registryState.chip = {
			label: "claude",
			provider: "claude",
			since: 1000,
			cols: 46,
			rows: 20,
		};
		const { getByRole, container } = renderPane();

		expect(getByRole("status")).toHaveTextContent(/phone watching/i);
		expect(
			container
				.querySelector(".shell-terminal-pane")!
				.getAttribute("data-phone-watching"),
		).toBe("true");
	});

	it("renders the pleat when the registry reports one", () => {
		registryState.pleat = { from: 1000, to: 2000, cols: 46, rows: 20 };
		const { container } = renderPane();
		expect(
			container
				.querySelector(".shell-terminal-pane")!
				.getAttribute("data-phone-watching"),
		).toBe("false");
		expect(container.querySelector(".shell-watch-pleat")).not.toBeNull();
	});
});
