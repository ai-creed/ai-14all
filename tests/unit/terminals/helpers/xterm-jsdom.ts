// Must stay the first import: it has to run before xterm's module body.
import { installCanvasStub } from "./canvas-stub";
import { Terminal } from "xterm";

const referenceHosts = new WeakMap<Terminal, HTMLElement>();

export function installMatchMediaPolyfill(): void {
	window.matchMedia = ((media: string) => ({
		matches: false,
		media,
		addListener() {},
		removeListener() {},
		addEventListener() {},
		removeEventListener() {},
	})) as unknown as typeof window.matchMedia;
}

export function installXtermJsdomPolyfills(): void {
	installMatchMediaPolyfill();
	installCanvasStub();
}

export function writeAsync(term: Terminal, data: string): Promise<void> {
	return new Promise((resolve) => term.write(data, resolve));
}

export function makeReferenceTerminal(opts: {
	cols: number;
	rows: number;
	scrollback: number;
}): Terminal {
	installXtermJsdomPolyfills();
	const term = new Terminal({
		cols: opts.cols,
		rows: opts.rows,
		scrollback: opts.scrollback,
		allowProposedApi: true,
	});
	const host = document.createElement("div");
	document.body.appendChild(host);
	term.open(host);
	referenceHosts.set(term, host);
	return term;
}

export function snapshotState(term: Terminal) {
	const buffer = term.buffer.active;
	const lines: string[] = [];
	for (let i = 0; i < buffer.length; i++) {
		lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
	}
	return {
		type: buffer.type,
		cursorX: buffer.cursorX,
		cursorY: buffer.cursorY,
		viewportY: buffer.viewportY,
		baseY: buffer.baseY,
		lines,
		modes: { ...term.modes },
	};
}

/** Disposing before xterm's pending render rAF fires makes that callback throw. */
export async function disposeAfterRender(term: Terminal): Promise<void> {
	await new Promise<void>((resolve) =>
		requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
	);
	term.dispose();
	referenceHosts.get(term)?.remove();
	referenceHosts.delete(term);
}
