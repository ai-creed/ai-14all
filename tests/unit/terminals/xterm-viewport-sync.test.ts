// The harness must load before xterm (it stubs canvas for xterm's module body).
import {
	disposeAfterRender,
	makeReferenceTerminal,
} from "./helpers/xterm-jsdom";
import { Terminal } from "xterm";
import { describe, expect, it, vi } from "vitest";
import {
	clearStaleScrollIgnore,
	syncViewportFromBuffer,
} from "../../../src/features/terminals/logic/xterm-viewport-sync";

type CoreWithViewport = {
	_core: { viewport: { reset(): void; _ignoreNextScrollEvent: boolean } };
};

describe("syncViewportFromBuffer", () => {
	it("the installed xterm exposes _core.viewport.reset", async () => {
		const term = makeReferenceTerminal({ cols: 80, rows: 24, scrollback: 100 });
		expect(
			typeof (term as unknown as CoreWithViewport)._core.viewport.reset,
		).toBe("function");
		await disposeAfterRender(term);
	});

	it("calls viewport.reset exactly once", async () => {
		const term = makeReferenceTerminal({ cols: 80, rows: 24, scrollback: 100 });
		const spy = vi.spyOn(
			(term as unknown as CoreWithViewport)._core.viewport,
			"reset",
		);
		syncViewportFromBuffer(term);
		expect(spy).toHaveBeenCalledTimes(1);
		await disposeAfterRender(term);
	});

	it("the installed xterm Viewport tracks _ignoreNextScrollEvent as a boolean", async () => {
		const term = makeReferenceTerminal({ cols: 80, rows: 24, scrollback: 100 });
		expect(
			typeof (term as unknown as CoreWithViewport)._core.viewport
				._ignoreNextScrollEvent,
		).toBe("boolean");
		await disposeAfterRender(term);
	});

	// While parked or hidden, syncScrollArea sets the flag before assigning
	// scrollTop, but a display:none element fires no scroll event to consume
	// it. A stale flag would swallow the user's first wheel scroll after show.
	it("clearStaleScrollIgnore clears a stale flag left from the hidden period", async () => {
		const term = makeReferenceTerminal({ cols: 80, rows: 24, scrollback: 100 });
		const viewport = (term as unknown as CoreWithViewport)._core.viewport;
		viewport._ignoreNextScrollEvent = true;
		clearStaleScrollIgnore(term);
		expect(viewport._ignoreNextScrollEvent).toBe(false);
		await disposeAfterRender(term);
	});

	// A fit that resizes the now-visible terminal writes scrollTop and sets the
	// flag for the scroll event that write will fire; the resync must keep it.
	it("syncViewportFromBuffer keeps a flag set by a fit-time scrollTop write", async () => {
		const term = makeReferenceTerminal({ cols: 80, rows: 24, scrollback: 100 });
		const viewport = (term as unknown as CoreWithViewport)._core.viewport;
		viewport._ignoreNextScrollEvent = true;
		syncViewportFromBuffer(term);
		expect(viewport._ignoreNextScrollEvent).toBe(true);
		await disposeAfterRender(term);
	});

	it("clearStaleScrollIgnore is a no-op when the terminal has no viewport", () => {
		const term = new Terminal();
		expect(() => clearStaleScrollIgnore(term)).not.toThrow();
		term.dispose();
	});

	it("is a no-op when the terminal has no viewport (never opened)", () => {
		const term = new Terminal();
		expect(() => syncViewportFromBuffer(term)).not.toThrow();
		term.dispose();
	});
});
