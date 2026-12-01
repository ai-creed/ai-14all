// The harness must load before xterm (it stubs canvas for xterm's module body).
import {
	disposeAfterRender,
	installXtermJsdomPolyfills,
	makeReferenceTerminal,
	snapshotState,
	writeAsync,
} from "./helpers/xterm-jsdom";
import { Terminal } from "xterm";
import { FitAddon } from "@xterm/addon-fit";
import {
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
	type MockInstance,
} from "vitest";
import {
	createDefaultTerminal,
	createTerminalRegistry,
	HARD_CAP_BYTES,
	TERMINAL_FONT_FAMILY,
	PARKING_HOST_ATTR,
	type AttachHandle,
	type TerminalRegistry,
	type TerminalRegistryDeps,
} from "../../../src/features/terminals/logic/terminal-registry";
import { TERMINAL_SCROLLBACK_ROWS } from "../../../shared/constants/terminal-geometry";
import { MEASURE_FRAME_BUDGET } from "../../../src/features/terminals/logic/when-measured";
import { makeManualFrames, type ManualFrames } from "./helpers/manual-frames";
import type { TerminalWatchStateEvent } from "../../../shared/contracts/events";

type Geometry = { cols: number; rows: number; scrollback: number };

const SMALL: Geometry = { cols: 20, rows: 5, scrollback: 50 };
const ID = "session-1";

type CoreInternals = {
	_core: {
		coreService: {
			triggerDataEvent(data: string, wasUserInput?: boolean): void;
		};
		coreMouseService: {
			triggerMouseEvent(e: {
				col: number;
				row: number;
				x: number;
				y: number;
				button: number;
				action: number;
				ctrl?: boolean;
				alt?: boolean;
				shift?: boolean;
			}): boolean;
		};
	};
};
const core = (term: Terminal) => (term as unknown as CoreInternals)._core;

const MOUSE_BUTTON_WHEEL = 4;
const MOUSE_ACTION_UP = 0;

const createdTerms: Terminal[] = [];
const referenceTerms: Terminal[] = [];
const containers: HTMLElement[] = [];

/** Lets xterm's pending render frames run so a later dispose() cannot race them. */
function settleRender(): Promise<void> {
	return new Promise((resolve) =>
		requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
	);
}

function newContainer(): HTMLElement {
	const el = document.createElement("div");
	document.body.appendChild(el);
	containers.push(el);
	return el;
}

function makeRef(geom: Geometry): Terminal {
	const term = makeReferenceTerminal(geom);
	referenceTerms.push(term);
	return term;
}

/**
 * A seed that settles synchronously inside `.then`, so suites that do not
 * exercise the watch protocol see entries resolve (not owned) at creation.
 */
const settledNullSeed = () => ({
	then(onSettled: (seed: null) => void) {
		onSettled(null);
	},
});

function setup(
	geom: Geometry = SMALL,
	extra: Partial<
		Pick<TerminalRegistryDeps, "publishE2eSeam" | "client" | "now">
	> = {},
) {
	const frames: ManualFrames = makeManualFrames();
	const terms: Terminal[] = [];
	const writeSpies: Array<MockInstance<Terminal["write"]>> = [];
	const createTerminal = vi.fn(() => {
		const term = new Terminal({ ...geom });
		const fitAddon = new FitAddon();
		term.loadAddon(fitAddon);
		writeSpies.push(vi.spyOn(term, "write"));
		terms.push(term);
		createdTerms.push(term);
		return { term, fitAddon };
	});
	const client = {
		sendInput: vi.fn(() => Promise.resolve()),
		onWatchState: vi.fn(() => () => {}),
		getWatchState: vi.fn(settledNullSeed),
	} as unknown as TerminalRegistryDeps["client"] & {
		sendInput: ReturnType<typeof vi.fn>;
	};
	const log = vi.fn();
	const registry = createTerminalRegistry({
		createTerminal,
		client,
		document,
		frames,
		log,
		...extra,
	});
	return { registry, frames, createTerminal, client, log, terms, writeSpies };
}

function parkingHost(): HTMLElement | null {
	return document.querySelector(`[${PARKING_HOST_ATTR}]`);
}

function isParked(term: Terminal): boolean {
	return term.element?.parentElement === parkingHost();
}

/**
 * Runs one script against a registry entry and a never-parked reference
 * terminal of the same geometry, so every case asserts the registry is
 * indistinguishable from a pane that was never unmounted.
 */
function startDifferential(geom: Geometry) {
	const h = setup(geom);
	const ref = makeRef(geom);
	let handle: AttachHandle = h.registry.attach(ID, newContainer());
	const term = handle.term;
	return {
		...h,
		ref,
		term,
		get handle() {
			return handle;
		},
		async both(data: string) {
			h.registry.write(ID, data);
			await h.registry.flush(ID);
			await writeAsync(ref, data);
		},
		/** Detach, deliver `whileParked` through the registry, then attach to a fresh container. */
		async park(whileParked: string[] = []) {
			await h.registry.flush(ID);
			h.registry.detach(handle);
			expect(isParked(term)).toBe(true);
			for (const data of whileParked) {
				h.registry.write(ID, data);
				await writeAsync(ref, data);
			}
			handle = h.registry.attach(ID, newContainer());
			await h.registry.flush(ID);
			expect(handle.term).toBe(term);
		},
		resize(cols: number, rows: number) {
			term.resize(cols, rows);
			ref.resize(cols, rows);
		},
		scrollToLine(line: number) {
			term.scrollToLine(line);
			ref.scrollToLine(line);
		},
		expectSameAsReference() {
			expect(snapshotState(term)).toEqual(snapshotState(ref));
		},
	};
}

function lineText(term: Terminal, y: number): string {
	return term.buffer.active.getLine(y)?.translateToString(true) ?? "";
}

beforeAll(() => {
	installXtermJsdomPolyfills();
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await settleRender();
	for (const term of createdTerms.splice(0)) term.dispose();
	for (const term of referenceTerms.splice(0)) await disposeAfterRender(term);
	for (const el of containers.splice(0)) el.remove();
	for (const host of document.querySelectorAll(`[${PARKING_HOST_ATTR}]`)) {
		host.remove();
	}
	delete (window as unknown as Record<string, unknown>)
		.__ai14allE2eTerminalDebug;
	delete (window as unknown as Record<string, unknown>)
		.__ai14allTerminalRegistry;
});

describe("terminal registry: entry lifecycle", () => {
	it("attach after detach returns the same Terminal and open() runs once", async () => {
		const openSpy = vi.spyOn(Terminal.prototype, "open");
		try {
			const { registry, createTerminal } = setup();
			const first = registry.attach(ID, newContainer());
			registry.detach(first);
			const secondContainer = newContainer();
			const second = registry.attach(ID, secondContainer);
			expect(second.term).toBe(first.term);
			expect(second.fitAddon).toBe(first.fitAddon);
			expect(second.token).not.toBe(first.token);
			expect(secondContainer.contains(second.term.element ?? null)).toBe(true);
			expect(createTerminal).toHaveBeenCalledTimes(1);
			expect(openSpy).toHaveBeenCalledTimes(1);
			expect(openSpy.mock.calls[0]?.[0]).toBe(parkingHost());
		} finally {
			openSpy.mockRestore();
		}
	});

	it("parking host is aria-hidden, display:none, carries data-terminal-parking-host", () => {
		const { registry } = setup();
		expect(parkingHost()).toBeNull();
		registry.start();
		registry.start();
		const hosts = document.querySelectorAll(`[${PARKING_HOST_ATTR}]`);
		expect(hosts).toHaveLength(1);
		const host = hosts[0] as HTMLElement;
		expect(host.parentElement).toBe(document.body);
		expect(host.getAttribute("aria-hidden")).toBe("true");
		expect(host.style.display).toBe("none");
		expect(PARKING_HOST_ATTR).toBe("data-terminal-parking-host");
	});

	it("second attach steals the element; stale detach is a no-op; isCurrent reflects ownership", () => {
		const { registry, frames } = setup();
		const c1 = newContainer();
		const c2 = newContainer();
		const h1 = registry.attach(ID, c1);
		const staleMeasure = vi.fn();
		vi.spyOn(h1.fitAddon, "proposeDimensions").mockReturnValue({
			cols: 20,
			rows: 5,
		});
		h1.whenMeasured(staleMeasure);
		const h2 = registry.attach(ID, c2);
		expect(c2.contains(h2.term.element ?? null)).toBe(true);
		expect(c1.contains(h2.term.element ?? null)).toBe(false);
		expect(registry.isCurrent(h1)).toBe(false);
		expect(registry.isCurrent(h2)).toBe(true);

		// The newer attach cancelled the stale handle's measurement poll.
		frames.tick();
		expect(staleMeasure).not.toHaveBeenCalled();

		registry.detach(h1);
		expect(c2.contains(h2.term.element ?? null)).toBe(true);
		expect(registry.isCurrent(h2)).toBe(true);

		registry.detach(h2);
		expect(isParked(h2.term)).toBe(true);
		expect(registry.isCurrent(h2)).toBe(false);
	});

	it("detach cancels the handle's pending whenMeasured", () => {
		const { registry, frames } = setup();
		const handle = registry.attach(ID, newContainer());
		vi.spyOn(handle.fitAddon, "proposeDimensions").mockReturnValue({
			cols: 20,
			rows: 5,
		});
		const measured = vi.fn();
		handle.whenMeasured(measured);
		registry.detach(handle);
		expect(frames.pending()).toBe(0);
		frames.tick();
		expect(measured).not.toHaveBeenCalled();
	});

	it("release while attached defers dispose until detach", async () => {
		const { registry } = setup();
		const handle = registry.attach(ID, newContainer());
		await settleRender();
		const dispose = vi.spyOn(handle.term, "dispose");
		registry.release(ID);
		expect(dispose).not.toHaveBeenCalled();
		expect(registry.has(ID)).toBe(true);
		registry.detach(handle);
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(registry.has(ID)).toBe(false);
	});

	it("release while parked disposes now", async () => {
		const { registry } = setup();
		const handle = registry.attach(ID, newContainer());
		registry.detach(handle);
		await settleRender();
		const dispose = vi.spyOn(handle.term, "dispose");
		registry.release(ID);
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(registry.has(ID)).toBe(false);
		// A late detach from the pane that owned it is harmless.
		expect(() => registry.detach(handle)).not.toThrow();
	});

	it("write after release is dropped and does not recreate the entry", async () => {
		const { registry, createTerminal } = setup();
		registry.write(ID, "first");
		await registry.flush(ID);
		await settleRender();
		registry.release(ID);
		registry.write(ID, "second");
		expect(registry.has(ID)).toBe(false);
		expect(createTerminal).toHaveBeenCalledTimes(1);
		expect(() => registry.attach(ID, newContainer())).toThrow(
			"terminal-registry: session released",
		);

		registry.release("never-seen");
		registry.write("never-seen", "orphan");
		expect(registry.has("never-seen")).toBe(false);
		expect(createTerminal).toHaveBeenCalledTimes(1);
	});

	it("pending rAF drain after release does not throw", async () => {
		const { registry, frames, writeSpies } = setup();
		registry.write(ID, "queued");
		expect(frames.pending()).toBe(1);
		await settleRender();
		registry.release(ID);
		expect(() => frames.tick()).not.toThrow();
		expect(writeSpies[0]).not.toHaveBeenCalled();

		// Even if the scheduler fails to honor cancel, the drain must not touch a disposed terminal.
		const lax = setup();
		lax.frames.cancel.mockImplementation(() => {});
		lax.registry.write("lax", "queued");
		await settleRender();
		lax.registry.release("lax");
		expect(() => lax.frames.tick()).not.toThrow();
		expect(lax.writeSpies[0]).not.toHaveBeenCalled();
	});

	it("onData forwards input to client.sendInput once per keystroke across remounts", () => {
		const { registry, client } = setup();
		for (let i = 0; i < 2; i++) {
			registry.detach(registry.attach(ID, newContainer()));
		}
		const handle = registry.attach(ID, newContainer());
		core(handle.term).coreService.triggerDataEvent("x", true);
		expect(client.sendInput).toHaveBeenCalledTimes(1);
		expect(client.sendInput).toHaveBeenCalledWith(ID, "x");
	});

	it("lastTitle records titles emitted while parked", async () => {
		const { registry } = setup();
		const first = registry.attach(ID, newContainer());
		expect(first.lastTitle).toBeNull();
		registry.detach(first);
		registry.write(ID, "\x1b]0;hello\x07");
		await registry.flush(ID);
		const second = registry.attach(ID, newContainer());
		expect(second.lastTitle).toBe("hello");
		expect(first.lastTitle).toBe("hello");
	});

	it("ensureSearchAddon loads lazily, opts into the proposed API, and is kept for the entry", () => {
		const { registry } = setup();
		const first = registry.attach(ID, newContainer());
		expect(first.term.options.allowProposedApi).toBeFalsy();
		const addon = first.ensureSearchAddon();
		expect(first.term.options.allowProposedApi).toBe(true);
		expect(first.ensureSearchAddon()).toBe(addon);
		registry.detach(first);
		const second = registry.attach(ID, newContainer());
		expect(second.ensureSearchAddon()).toBe(addon);
	});
});

describe("terminal registry: output path", () => {
	it("a >256 KiB burst while parked is delivered completely and in order", async () => {
		const { registry, frames, terms, writeSpies } = setup();
		registry.detach(registry.attach(ID, newContainer()));
		const write = writeSpies[0];
		expect(write).toBeDefined();

		const chunks = Array.from({ length: 75 }, (_, i) =>
			Array.from(
				{ length: 256 },
				(_, j) =>
					`${String(i + 1).padStart(2, "0")}:${String(j).padStart(3, "0")}:abcdefg\r\n`,
			).join(""),
		);
		expect(chunks.every((c) => c.length === 4096)).toBe(true);
		const input = chunks.join("");
		expect(input.length).toBe(307_200);

		chunks.forEach((chunk, i) => {
			registry.write(ID, chunk);
			// The hard cap drains synchronously the moment chunk 64 lands.
			expect(write!.mock.calls.length).toBe(i + 1 >= 64 ? 1 : 0);
		});
		expect(HARD_CAP_BYTES).toBe(64 * 4096);
		expect(write!.mock.calls[0]?.[0]).toBe(chunks.slice(0, 64).join(""));

		frames.tick();
		expect(write!.mock.calls.length).toBe(2);
		expect(write!.mock.calls[1]?.[0]).toBe(chunks.slice(64).join(""));

		const delivered = write!.mock.calls.map((c) => c[0] as string).join("");
		expect(delivered).toBe(input);

		await registry.flush(ID);
		const ref = makeRef(SMALL);
		await writeAsync(ref, input);
		expect(snapshotState(terms[0]!)).toEqual(snapshotState(ref));
	});

	it("coalesces writes within a frame into one term.write", () => {
		const { registry, frames, writeSpies } = setup();
		registry.write(ID, "a");
		registry.write(ID, "b");
		registry.write(ID, "c");
		expect(frames.pending()).toBe(1);
		expect(writeSpies[0]).not.toHaveBeenCalled();
		frames.tick();
		expect(writeSpies[0]).toHaveBeenCalledTimes(1);
		expect(writeSpies[0]?.mock.calls[0]?.[0]).toBe("abc");
	});
});

describe("terminal registry: state survives park (differential against a never-parked reference)", () => {
	it("F1a saved cursor survives park", async () => {
		const d = startDifferential(SMALL);
		await d.both("abc\x1b7\r\nzz");
		await d.park();
		await d.both("\x1b8X");
		expect(lineText(d.term, 0)).toBe("abcX");
		d.expectSameAsReference();
	});

	it("F1b scroll region survives park", async () => {
		const d = startDifferential({ ...SMALL, rows: 6 });
		await d.both("\x1b[2;4r");
		await d.both([1, 2, 3, 4, 5, 6].map((r) => `\x1b[${r};1Hr${r}`).join(""));
		await d.park();
		await d.both("\x1b[4;1H\n");
		expect([0, 1, 2, 3, 4, 5].map((y) => lineText(d.term, y))).toEqual([
			"r1",
			"r3",
			"r4",
			"",
			"r5",
			"r6",
		]);
		d.expectSameAsReference();
	});

	it("F2 split CSI continues across park", async () => {
		const d = startDifferential(SMALL);
		await d.both("abc\x1b[?100");
		await d.park();
		await d.both("6h");
		expect(lineText(d.term, 0)).toBe("abc");
		d.expectSameAsReference();

		await d.both("\x1b[?1000h");
		d.client.sendInput.mockClear();
		core(d.term).coreMouseService.triggerMouseEvent({
			col: 1,
			row: 1,
			x: 0,
			y: 0,
			button: MOUSE_BUTTON_WHEEL,
			action: MOUSE_ACTION_UP,
		});
		expect(d.client.sendInput).toHaveBeenCalledTimes(1);
		const payload = d.client.sendInput.mock.calls[0]?.[1] as string;
		expect(payload.startsWith("\x1b[<")).toBe(true);
	});

	it("Codex startup plus >256 KiB redraw restores alt screen and modes", async () => {
		const d = startDifferential(SMALL);
		d.registry.write(
			ID,
			"\x1b[?2004h\x1b[?1004h\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h",
		);
		let redraw = "";
		for (let f = 0; f < 2000; f++) {
			let frame = "\x1b[H";
			for (let r = 0; r < 20; r++) {
				frame += `f${f} r${r}`.padEnd(18, ".") + "\r\n";
			}
			redraw += frame;
			d.registry.write(ID, frame);
		}
		expect(redraw.length).toBeGreaterThan(HARD_CAP_BYTES);
		await d.park();
		const snap = snapshotState(d.term);
		expect(snap.type).toBe("alternate");
		expect(snap.modes.mouseTrackingMode).toBe("any");
		expect(snap.modes.bracketedPasteMode).toBe(true);
		expect(snap.modes.sendFocusMode).toBe(true);

		await writeAsync(
			d.ref,
			"\x1b[?2004h\x1b[?1004h\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h" +
				redraw,
		);
		d.expectSameAsReference();
	});

	it("modes disabled later stay disabled", async () => {
		const d = startDifferential(SMALL);
		await d.both("\x1b[?1049h\x1b[?1000h");
		await d.both("full screen app");
		await d.both("\x1b[?1049l\x1b[?1000l");
		await d.park();
		const snap = snapshotState(d.term);
		expect(snap.type).toBe("normal");
		expect(snap.modes.mouseTrackingMode).toBe("none");
		d.expectSameAsReference();
	});

	it("F3 resize ordering matches the reference", async () => {
		const d = startDifferential({ cols: 5, rows: 5, scrollback: 50 });
		await d.both("abcdefghij\rZ");
		await d.park();
		d.resize(10, 5);
		d.expectSameAsReference();
	});

	it(
		"F4 full 10 000-row coloured scrollback survives",
		{ timeout: 60_000 },
		async () => {
			const geom = { cols: 200, rows: 24, scrollback: 10_000 };
			const d = startDifferential(geom);
			const lines: string[] = [];
			for (let i = 0; i < 10_024; i++) {
				const [a, b] = i % 2 === 0 ? ["31", "32"] : ["32", "31"];
				lines.push(
					`\x1b[${a}m${String(i).padStart(6, "0")}${"r".repeat(94)}\x1b[${b}m${"g".repeat(99)}`,
				);
			}
			const data = lines.join("\r\n");
			await d.both(data);
			await d.park();
			const buffer = d.term.buffer.active;
			expect(buffer.baseY).toBe(10_000);
			const refBuffer = d.ref.buffer.active;
			for (const y of [0, 5000, 10_023]) {
				expect(lineText(d.term, y)).toBe(lineText(d.ref, y));
				for (const x of [0, 100, 198]) {
					expect(buffer.getLine(y)?.getCell(x)?.getFgColor()).toBe(
						refBuffer.getLine(y)?.getCell(x)?.getFgColor(),
					);
				}
			}
			expect(lineText(d.term, 5000).startsWith("005000")).toBe(true);
			expect(buffer.getLine(5000)?.getCell(0)?.getFgColor()).toBe(1);
			expect(buffer.getLine(5000)?.getCell(100)?.getFgColor()).toBe(2);
		},
	);
});

describe("terminal registry: viewport follows the buffer across park", () => {
	const numbered = (prefix: string, from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);

	function topLine(term: Terminal): string {
		return lineText(term, term.buffer.active.viewportY);
	}

	it("F5 trim kept", async () => {
		const d = startDifferential({ cols: 20, rows: 5, scrollback: 5 });
		await d.both(numbered("L", 0, 9).join("\r\n"));
		d.scrollToLine(3);
		expect(topLine(d.term)).toBe("L3");
		await d.park(["\r\nA\r\nB"]);
		expect(topLine(d.term)).toBe("L3");
		expect(d.term.buffer.active.viewportY).toBe(d.ref.buffer.active.viewportY);
		d.expectSameAsReference();
	});

	it("F5 trim lost", async () => {
		const d = startDifferential({ cols: 20, rows: 5, scrollback: 5 });
		await d.both(numbered("L", 0, 9).join("\r\n"));
		d.scrollToLine(3);
		await d.park(["\r\n" + numbered("N", 0, 5).join("\r\n")]);
		expect(d.term.buffer.active.viewportY).toBe(0);
		expect(topLine(d.term)).toBe(topLine(d.ref));
		d.expectSameAsReference();
	});

	it("R2-1 widening reflow", async () => {
		const d = startDifferential({ cols: 5, rows: 5, scrollback: 50 });
		await d.both(
			[...numbered("p", 0, 9), "abcdefghij", ...numbered("t", 0, 9)].join(
				"\r\n",
			),
		);
		d.scrollToLine(11);
		expect(d.term.buffer.active.viewportY).toBe(11);
		await d.park();
		d.resize(10, 5);
		expect(d.term.buffer.active.viewportY).toBe(11);
		expect(topLine(d.term)).toBe("t0");
		d.expectSameAsReference();
	});

	it("reflow plus trim in one park", async () => {
		const d = startDifferential({ cols: 5, rows: 5, scrollback: 20 });
		await d.both(
			[...numbered("p", 0, 9), "abcdefghij", ...numbered("t", 0, 9)].join(
				"\r\n",
			),
		);
		d.scrollToLine(11);
		await d.park(["\r\n" + numbered("u", 0, 4).join("\r\n")]);
		d.resize(10, 5);
		expect(d.term.buffer.active.viewportY).toBe(d.ref.buffer.active.viewportY);
		expect(topLine(d.term)).toBe(topLine(d.ref));
		d.expectSameAsReference();
	});
});

describe("terminal registry: measurement", () => {
	class FakeResizeObserver {
		static instances: FakeResizeObserver[] = [];
		observed: Element[] = [];
		disconnected = false;
		constructor(private readonly cb: ResizeObserverCallback) {
			FakeResizeObserver.instances.push(this);
		}
		observe(el: Element) {
			this.observed.push(el);
		}
		unobserve() {}
		disconnect() {
			this.disconnected = true;
		}
		/** Deliver one entry whose content box is width×height (jsdom lays out everything as 0×0). */
		fire(width = 0, height = 0) {
			const entry = {
				target: this.observed[0],
				contentRect: { width, height },
			} as unknown as ResizeObserverEntry;
			this.cb([entry], this as unknown as ResizeObserver);
		}
	}

	/** Attach, start a measurement and run it past the frame budget so it waits on render/resize. */
	function exhaustMeasurement() {
		FakeResizeObserver.instances = [];
		vi.stubGlobal("ResizeObserver", FakeResizeObserver);
		const h = setup();
		const container = newContainer();
		const handle = h.registry.attach(ID, container);
		const propose = vi
			.spyOn(handle.fitAddon, "proposeDimensions")
			.mockReturnValue(undefined);
		const measured = vi.fn();
		handle.whenMeasured(measured);
		for (let i = 0; i < MEASURE_FRAME_BUDGET; i++) h.frames.tick();
		expect(h.frames.pending()).toBe(0);
		const observer = FakeResizeObserver.instances.at(-1);
		expect(observer?.observed).toEqual([container]);
		return { ...h, handle, propose, measured, observer: observer! };
	}

	it("re-arms on the first callback when it is a real resize of a 0x0 container (no initial callback)", () => {
		const { frames, propose, measured, observer } = exhaustMeasurement();
		propose.mockReturnValue({ cols: 80, rows: 24 });
		observer.fire(800, 400); // the 0→800×400 resize is the first delivery
		expect(frames.pending()).toBe(1);
		frames.tick();
		expect(measured).toHaveBeenCalledTimes(1);
	});

	it("re-arms on container resize after the budget, ignoring an initial same-size callback", () => {
		const { registry, frames, log, handle, propose, measured, observer } =
			exhaustMeasurement();
		expect(log).toHaveBeenCalledWith("terminal-measure-deferred", {
			terminalSessionId: ID,
		});

		observer.fire(0, 0); // delivered right after observe() at the observed size: not a resize
		expect(frames.pending()).toBe(0);

		propose.mockReturnValue({ cols: 20, rows: 5 });
		observer.fire(800, 400);
		expect(frames.pending()).toBe(1);
		expect(observer.disconnected).toBe(true);
		frames.tick();
		expect(measured).toHaveBeenCalledTimes(1);
		expect(registry.debugEntries()[0]?.measuredEver).toBe(true);

		// A second deferral within the same attach logs nothing new.
		propose.mockReturnValue(undefined);
		handle.whenMeasured(vi.fn());
		for (let i = 0; i < MEASURE_FRAME_BUDGET; i++) frames.tick();
		expect(
			log.mock.calls.filter((c) => c[0] === "terminal-measure-deferred"),
		).toHaveLength(1);
	});
});

describe("terminal registry: e2e seam", () => {
	it("held attach keeps the element parked and defers measurement until release of the hold", () => {
		const { registry, frames } = setup();
		registry.setAttachHold(true);
		const container = newContainer();
		const handle = registry.attach(ID, container);
		expect(isParked(handle.term)).toBe(true);
		expect(registry.isCurrent(handle)).toBe(true);
		vi.spyOn(handle.fitAddon, "proposeDimensions").mockReturnValue({
			cols: 20,
			rows: 5,
		});
		const measured = vi.fn();
		handle.whenMeasured(measured);
		expect(frames.pending()).toBe(0);
		frames.tick();
		expect(measured).not.toHaveBeenCalled();
		expect(registry.debugEntries()[0]).toMatchObject({
			parked: true,
			attached: true,
			attachedEver: false,
			measuredEver: false,
		});

		registry.setAttachHold(false);
		expect(container.contains(handle.term.element ?? null)).toBe(true);
		expect(frames.pending()).toBe(1);
		frames.tick();
		expect(measured).toHaveBeenCalledTimes(1);
		expect(registry.debugEntries()[0]).toMatchObject({
			parked: false,
			attached: true,
			attachedEver: true,
			measuredEver: true,
		});
	});

	it("detaching a held handle drops the hold record", () => {
		const { registry, frames } = setup();
		registry.setAttachHold(true);
		const container = newContainer();
		const handle = registry.attach(ID, container);
		const measured = vi.fn();
		handle.whenMeasured(measured);
		registry.detach(handle);
		expect(registry.isCurrent(handle)).toBe(false);
		registry.setAttachHold(false);
		expect(isParked(handle.term)).toBe(true);
		expect(frames.pending()).toBe(0);
		expect(registry.debugEntries()[0]).toMatchObject({
			attached: false,
			attachedEver: false,
		});
	});

	it("debugEntries reports createdBy/writtenChars/parked/attachedEver/measuredEver", async () => {
		const { registry, frames } = setup();
		registry.setAttachHold(true);
		registry.attach("by-attach", newContainer());
		registry.write("by-write", "hello");
		const byId = () =>
			Object.fromEntries(registry.debugEntries().map((e) => [e.sessionId, e]));

		expect(byId()["by-attach"]).toEqual({
			sessionId: "by-attach",
			createdBy: "attach",
			writtenChars: 0,
			parked: true,
			attachedEver: false,
			measuredEver: false,
			attached: true,
		});
		expect(byId()["by-write"]).toMatchObject({
			createdBy: "write",
			writtenChars: 0,
			parked: true,
			attached: false,
		});
		frames.tick();
		expect(byId()["by-write"]?.writtenChars).toBe(5);
		registry.write("by-write", "abc");
		await registry.flush("by-write");
		expect(byId()["by-write"]?.writtenChars).toBe(8);

		registry.setAttachHold(false);
		expect(byId()["by-attach"]).toMatchObject({
			parked: false,
			attachedEver: true,
			writtenChars: 0,
		});
	});

	it("window seam is absent without the flag", () => {
		const win = window as unknown as Record<string, unknown>;
		const { registry } = setup(SMALL, { publishE2eSeam: true });
		registry.start();
		registry.write(ID, "x");
		expect(win.__ai14allTerminalRegistry).toBeUndefined();
	});

	it("window seam is published when the flag is set", () => {
		const win = window as unknown as Record<string, unknown>;
		win.__ai14allE2eTerminalDebug = true;
		const { registry } = setup(SMALL, { publishE2eSeam: true });
		expect(win.__ai14allTerminalRegistry).toBeUndefined();
		registry.start();
		const seam = win.__ai14allTerminalRegistry as {
			entries: TerminalRegistry["debugEntries"];
			holdAttach: TerminalRegistry["setAttachHold"];
		};
		registry.write(ID, "x");
		expect(seam.entries().map((e) => e.sessionId)).toEqual([ID]);
		seam.holdAttach(true);
		const handle = registry.attach("held", newContainer());
		expect(isParked(handle.term)).toBe(true);
		seam.holdAttach(false);
		expect(isParked(handle.term)).toBe(false);
	});

	it("the default terminalRegistry does no work at import", async () => {
		vi.resetModules();
		const before = document.body.childElementCount;
		const mod =
			await import("../../../src/features/terminals/logic/terminal-registry");
		expect(mod.terminalRegistry).toBeDefined();
		expect(document.body.childElementCount).toBe(before);
		expect(parkingHost()).toBeNull();
		expect(
			(window as unknown as Record<string, unknown>).__ai14allTerminalRegistry,
		).toBeUndefined();
	});
});

describe("terminal registry: watch", () => {
	const WATCH_NOW = 9999;

	const owned = (
		over?: Partial<TerminalWatchStateEvent>,
	): TerminalWatchStateEvent => ({
		sessionId: ID,
		phoneOwned: true,
		wasPhoneOwned: false,
		cols: 46,
		rows: 58,
		provider: "claude",
		label: "claude",
		since: 1000,
		...over,
	});
	const ended = (
		over?: Partial<TerminalWatchStateEvent>,
	): TerminalWatchStateEvent =>
		owned({
			phoneOwned: false,
			wasPhoneOwned: true,
			cols: null,
			rows: null,
			...over,
		});

	/** Fake client whose `getWatchState` returns a deferred the test settles by hand. */
	function setupWatch() {
		const listeners = new Set<(ev: TerminalWatchStateEvent) => void>();
		const seeds = new Map<
			string,
			{
				promise: Promise<TerminalWatchStateEvent | null>;
				resolve(seed: TerminalWatchStateEvent | null): void;
			}
		>();
		const client = {
			sendInput: vi.fn(() => Promise.resolve()),
			onWatchState: vi.fn((l: (ev: TerminalWatchStateEvent) => void) => {
				listeners.add(l);
				return () => listeners.delete(l);
			}),
			getWatchState: vi.fn((sessionId: string) => {
				let resolve: (seed: TerminalWatchStateEvent | null) => void = () => {};
				const promise = new Promise<TerminalWatchStateEvent | null>((r) => {
					resolve = r;
				});
				seeds.set(sessionId, { promise, resolve });
				return promise;
			}),
		};
		const h = setup(SMALL, {
			client: client as unknown as TerminalRegistryDeps["client"],
			now: () => WATCH_NOW,
		});
		h.registry.start();
		return {
			...h,
			client,
			emit(ev: TerminalWatchStateEvent) {
				for (const l of [...listeners]) l(ev);
			},
			async settleSeed(seed: TerminalWatchStateEvent | null, id = ID) {
				const deferred = seeds.get(id);
				if (!deferred) throw new Error(`no seed requested for ${id}`);
				deferred.resolve(seed);
				await deferred.promise;
				await Promise.resolve();
			},
		};
	}

	function allText(term: Terminal): string {
		const buffer = term.buffer.active;
		const lines: string[] = [];
		for (let y = 0; y < buffer.length; y++) lines.push(lineText(term, y));
		return lines.join("\n");
	}

	function writtenData(spy: MockInstance<Terminal["write"]>): string {
		return spy.mock.calls.map((c) => String(c[0])).join("");
	}

	it("start() installs exactly one watch subscription", () => {
		const w = setupWatch();
		w.registry.start();
		expect(w.client.onWatchState).toHaveBeenCalledTimes(1);
	});

	it("A end-to-end: WIDE written, NARROW captured, stale false seed ignored", async () => {
		const w = setupWatch();
		w.registry.write(ID, "WIDE");
		expect(w.client.getWatchState).toHaveBeenCalledWith(ID);
		w.emit(owned());
		w.registry.write(ID, "NARROW");
		await w.settleSeed(null);
		await w.registry.flush(ID);
		const term = w.terms[0]!;
		expect(allText(term)).toContain("WIDE");
		expect(writtenData(w.writeSpies[0]!)).not.toContain("NARROW");
		expect(w.registry.readPleatBytes(ID)).toBe("NARROW");
		expect(w.registry.getWatch(ID).chip).toMatchObject({ since: 1000 });
	});

	it('C end-to-end: readPleatBytes(id) === "N0N1" and the terminal received neither chunk', async () => {
		const w = setupWatch();
		w.registry.write(ID, "N0");
		w.emit(owned({ wasPhoneOwned: true }));
		w.registry.write(ID, "N1");
		await w.settleSeed(owned());
		await w.registry.flush(ID);
		expect(w.registry.readPleatBytes(ID)).toBe("N0N1");
		const written = writtenData(w.writeSpies[0]!);
		expect(written).not.toContain("N0");
		expect(written).not.toContain("N1");
	});

	it("first-ended-event end-to-end: write N0, live ended(was true), write WIDE, seed settles last", async () => {
		const w = setupWatch();
		w.registry.write(ID, "N0");
		w.emit(ended());
		w.registry.write(ID, "WIDE");
		await w.settleSeed(owned());
		await w.registry.flush(ID);
		expect(w.registry.readPleatBytes(ID)).toBe("N0");
		const view = w.registry.getWatch(ID);
		expect(view.pleat?.to).not.toBeNull();
		expect(view.pleat?.to).not.toBeUndefined();
		expect(view.chip).toBeNull();
		const term = w.terms[0]!;
		expect(allText(term)).toContain("WIDE");
		expect(allText(term)).not.toContain("N0");
		expect(writtenData(w.writeSpies[0]!)).not.toContain("N0");
	});

	it("B end-to-end", async () => {
		const w = setupWatch();
		w.registry.attach(ID, newContainer());
		w.emit(owned());
		w.registry.write(ID, "NARROW");
		w.emit(ended());
		w.registry.write(ID, "WIDE2");
		await w.settleSeed(owned());
		await w.registry.flush(ID);
		const term = w.terms[0]!;
		expect(allText(term)).toContain("WIDE2");
		expect(writtenData(w.writeSpies[0]!)).not.toContain("NARROW");
		expect(w.registry.readPleatBytes(ID)).toBe("NARROW");
		expect(w.registry.getWatch(ID).chip).toBeNull();
	});

	it("D seed-first owned captures queued output", async () => {
		const w = setupWatch();
		w.registry.write(ID, "X");
		await w.settleSeed(owned());
		await w.registry.flush(ID);
		expect(w.registry.readPleatBytes(ID)).toBe("X");
		expect(writtenData(w.writeSpies[0]!)).not.toContain("X");
		expect(w.registry.getWatch(ID).chip).toMatchObject({ since: 1000 });
	});

	it("D seed null writes queued output", async () => {
		const w = setupWatch();
		w.registry.write(ID, "X");
		expect(w.writeSpies[0]).not.toHaveBeenCalled();
		await w.settleSeed(null);
		await w.registry.flush(ID);
		expect(allText(w.terms[0]!)).toContain("X");
		expect(w.registry.readPleatBytes(ID)).toBe("");
	});

	it("E contradiction after resolution logs terminal-watch-seed-inconsistent", async () => {
		const w = setupWatch();
		w.registry.write(ID, "X");
		await w.settleSeed(null);
		expect(w.log).not.toHaveBeenCalledWith(
			"terminal-watch-seed-inconsistent",
			expect.anything(),
		);
		w.emit(owned({ wasPhoneOwned: true }));
		expect(w.log).toHaveBeenCalledWith(
			"terminal-watch-seed-inconsistent",
			expect.objectContaining({ terminalSessionId: ID }),
		);
		// Still applied.
		expect(w.registry.getWatch(ID).chip).toMatchObject({ since: 1000 });
	});

	it("an event before the entry exists resolves it at creation: getWatchState not called, nothing queued", () => {
		const w = setupWatch();
		w.emit(owned());
		w.registry.write(ID, "X");
		expect(w.client.getWatchState).not.toHaveBeenCalled();
		expect(w.registry.readPleatBytes(ID)).toBe("X");
		expect(w.writeSpies[0]).not.toHaveBeenCalled();
	});

	it("F6: wide content, watch start, narrow content, detach + attach → terminal lines show only wide content; pleat bytes contain narrow; watch end → later output written", async () => {
		const w = setupWatch();
		const first = w.registry.attach(ID, newContainer());
		await w.settleSeed(null);
		w.registry.write(ID, "WIDE");
		await w.registry.flush(ID);
		w.emit(owned());
		w.registry.write(ID, "NARROW");
		w.registry.detach(first);
		const second = w.registry.attach(ID, newContainer());
		await w.registry.flush(ID);
		expect(second.term).toBe(first.term);
		expect(allText(second.term)).toContain("WIDE");
		expect(allText(second.term)).not.toContain("NARROW");
		expect(w.registry.readPleatBytes(ID)).toContain("NARROW");
		expect(w.registry.getWatch(ID).chip).not.toBeNull();

		w.emit(ended());
		w.registry.write(ID, "LATER");
		await w.registry.flush(ID);
		expect(allText(second.term)).toContain("LATER");
		expect(w.registry.readPleatBytes(ID)).toBe("NARROW");
	});

	it("watch starting while parked diverts bytes", async () => {
		const w = setupWatch();
		w.registry.write(ID, "W");
		await w.settleSeed(null);
		w.emit(owned());
		w.registry.write(ID, "N");
		await w.registry.flush(ID);
		const term = w.terms[0]!;
		expect(isParked(term)).toBe(true);
		expect(allText(term)).toContain("W");
		expect(writtenData(w.writeSpies[0]!)).not.toContain("N");
		expect(w.registry.readPleatBytes(ID)).toBe("N");
	});

	it("events for another session do not touch this session's watch", async () => {
		const w = setupWatch();
		w.registry.write(ID, "X");
		await w.settleSeed(null);
		w.emit(owned({ sessionId: "other" }));
		expect(w.registry.getWatch(ID).chip).toBeNull();
		expect(w.registry.getWatch("other").chip).not.toBeNull();
	});

	it("getWatch is referentially stable until chip/pleat change; subscribers are notified", async () => {
		const w = setupWatch();
		const listener = vi.fn();
		const unsubscribe = w.registry.subscribeWatch(ID, listener);
		const before = w.registry.getWatch(ID);
		expect(w.registry.getWatch(ID)).toBe(before);
		expect(before).toEqual({ chip: null, pleat: null });

		w.emit(owned());
		expect(listener).toHaveBeenCalled();
		const during = w.registry.getWatch(ID);
		expect(during).not.toBe(before);
		expect(w.registry.getWatch(ID)).toBe(during);

		w.registry.write(ID, "N");
		expect(w.registry.getWatch(ID)).toBe(during);

		listener.mockClear();
		w.registry.dismissPleat(ID);
		expect(listener).toHaveBeenCalled();
		expect(w.registry.getWatch(ID).pleat).toBeNull();
		expect(w.registry.readPleatBytes(ID)).toBe("");

		unsubscribe();
		listener.mockClear();
		w.emit(ended());
		expect(listener).not.toHaveBeenCalled();
	});

	it("release drops the session's watch state, notifies, and ignores later events", async () => {
		const w = setupWatch();
		w.registry.write(ID, "X");
		await w.settleSeed(null);
		w.emit(owned());
		w.registry.write(ID, "N");
		const listener = vi.fn();
		w.registry.subscribeWatch(ID, listener);
		w.registry.release(ID);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(w.registry.getWatch(ID)).toEqual({ chip: null, pleat: null });
		expect(w.registry.readPleatBytes(ID)).toBe("");
		w.emit(owned({ since: 2000 }));
		expect(w.registry.getWatch(ID).chip).toBeNull();
	});

	it("a seed settling after release-while-attached recreates no watch state", async () => {
		const w = setupWatch();
		w.registry.attach(ID, newContainer());
		w.registry.write(ID, "X");
		const listener = vi.fn();
		w.registry.subscribeWatch(ID, listener);
		w.registry.release(ID);
		listener.mockClear();
		await w.settleSeed(owned());
		expect(listener).not.toHaveBeenCalled();
		expect(w.registry.getWatch(ID)).toEqual({ chip: null, pleat: null });
		expect(w.registry.readPleatBytes(ID)).toBe("");
	});

	it("a null seed settling after release-while-attached writes no queued output", async () => {
		const w = setupWatch();
		w.registry.attach(ID, newContainer());
		w.registry.write(ID, "X");
		w.registry.release(ID);
		await w.settleSeed(null);
		await w.registry.flush(ID);
		expect(writtenData(w.writeSpies[0]!)).not.toContain("X");
	});

	it("a double unsubscribe does not drop a newer subscriber", () => {
		const w = setupWatch();
		const first = vi.fn();
		const unsubscribeFirst = w.registry.subscribeWatch(ID, first);
		unsubscribeFirst();
		const second = vi.fn();
		w.registry.subscribeWatch(ID, second);
		unsubscribeFirst();
		w.emit(owned());
		expect(second).toHaveBeenCalled();
		expect(first).not.toHaveBeenCalled();
	});

	it("a seed that rejects resolves as not owned", async () => {
		const w = setupWatch();
		w.client.getWatchState.mockImplementationOnce(() =>
			Promise.reject(new Error("ipc down")),
		);
		w.registry.write(ID, "X");
		await Promise.resolve();
		await Promise.resolve();
		await w.registry.flush(ID);
		expect(allText(w.terms[0]!)).toContain("X");
	});
});

describe("default terminal factory", () => {
	it("constructs xterm with the shared scrollback, font and accessibility options", () => {
		const { term } = createDefaultTerminal();
		try {
			expect(term.options.scrollback).toBe(TERMINAL_SCROLLBACK_ROWS);
			expect(term.options.fontFamily).toBe(TERMINAL_FONT_FAMILY);
			expect(term.options.cursorBlink).toBe(true);
			expect(term.options.screenReaderMode).toBe(true);
		} finally {
			term.dispose();
		}
	});
});

describe("memory stats", () => {
	it("lists a written session as unattached and unreleased", () => {
		const { registry } = setup();
		registry.write(ID, "hello");
		expect(registry.stats()).toEqual([
			{
				sessionId: ID,
				rowsHeld: expect.any(Number),
				cols: SMALL.cols,
				altScreen: false,
				attached: false,
				released: false,
			},
		]);
		expect(registry.stats()[0]?.rowsHeld).toBeGreaterThan(0);
	});

	it("drops a session once released and detached", () => {
		const { registry } = setup();
		const handle = registry.attach(ID, newContainer());
		registry.release(ID);
		expect(registry.stats()).toEqual([
			expect.objectContaining({
				sessionId: ID,
				attached: true,
				released: true,
			}),
		]);
		registry.detach(handle);
		expect(registry.stats()).toEqual([]);
	});

	it("reports isReleased only after release", () => {
		const { registry } = setup();
		expect(registry.isReleased(ID)).toBe(false);
		registry.release(ID);
		expect(registry.isReleased(ID)).toBe(true);
	});
});
