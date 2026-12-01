// The harness must load before xterm (it stubs canvas for xterm's module body).
import {
	disposeAfterRender,
	makeReferenceTerminal,
} from "./helpers/xterm-jsdom";
import { Terminal } from "xterm";
import { describe, expect, it, vi } from "vitest";
import { syncViewportFromBuffer } from "../../../src/features/terminals/logic/xterm-viewport-sync";

type CoreWithViewport = { _core: { viewport: { reset(): void } } };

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

	it("is a no-op when the terminal has no viewport (never opened)", () => {
		const term = new Terminal();
		expect(() => syncViewportFromBuffer(term)).not.toThrow();
		term.dispose();
	});
});
