import { describe, expect, it, vi } from "vitest";
import {
	MEASURE_FRAME_BUDGET,
	whenMeasured,
} from "../../../src/features/terminals/logic/when-measured";
import { makeManualFrames } from "./helpers/manual-frames";

function makeHarness() {
	const frames = makeManualFrames();
	let dims: { cols: number; rows: number } | undefined;
	let renderCb: (() => void) | undefined;
	let resizeCb: (() => void) | undefined;
	const renderDispose = vi.fn();
	const resizeDispose = vi.fn();
	const run = vi.fn();
	const onDeferred = vi.fn();
	const opts = {
		proposeDimensions: () => dims,
		onRender: (cb: () => void) => {
			renderCb = cb;
			return { dispose: renderDispose };
		},
		observeResize: (cb: () => void) => {
			resizeCb = cb;
			return resizeDispose;
		},
		frames,
		onDeferred,
		run,
	};
	return {
		opts,
		frames,
		tick: frames.tick,
		pending: frames.pending,
		run,
		onDeferred,
		renderDispose,
		resizeDispose,
		setDims: (d: typeof dims) => {
			dims = d;
		},
		fireRender: () => renderCb?.(),
		fireResize: () => resizeCb?.(),
		hasRender: () => renderCb !== undefined,
		hasResize: () => resizeCb !== undefined,
	};
}

function exhaust(h: ReturnType<typeof makeHarness>) {
	for (let i = 0; i < MEASURE_FRAME_BUDGET; i++) h.tick();
}

describe("whenMeasured", () => {
	it("runs once proposeDimensions becomes valid", () => {
		const h = makeHarness();
		whenMeasured(h.opts);
		h.tick();
		h.tick();
		h.tick();
		expect(h.run).not.toHaveBeenCalled();
		h.setDims({ cols: 87, rows: 23 });
		h.tick();
		expect(h.run).toHaveBeenCalledTimes(1);
		h.tick();
		h.tick();
		expect(h.run).toHaveBeenCalledTimes(1);
	});

	it("treats cols or rows of 0 as not ready", () => {
		const h = makeHarness();
		whenMeasured(h.opts);
		h.setDims({ cols: 0, rows: 23 });
		h.tick();
		h.setDims({ cols: 80, rows: 0 });
		h.tick();
		expect(h.run).not.toHaveBeenCalled();
		h.setDims({ cols: 80, rows: 24 });
		h.tick();
		expect(h.run).toHaveBeenCalledTimes(1);
	});

	it("after 120 frames stops polling, calls onDeferred once, re-arms on onRender", () => {
		const h = makeHarness();
		whenMeasured(h.opts);
		expect(h.hasRender()).toBe(false);
		exhaust(h);
		const requests = h.frames.request.mock.calls.length;
		h.tick();
		h.tick();
		expect(h.frames.request.mock.calls.length).toBe(requests);
		expect(h.onDeferred).toHaveBeenCalledTimes(1);
		expect(h.hasRender()).toBe(true);
		expect(h.hasResize()).toBe(true);

		h.setDims({ cols: 80, rows: 24 });
		h.fireRender();
		expect(h.renderDispose).toHaveBeenCalled();
		expect(h.resizeDispose).toHaveBeenCalled();
		h.tick();
		expect(h.run).toHaveBeenCalledTimes(1);
		expect(h.onDeferred).toHaveBeenCalledTimes(1);
	});

	it("re-arms on observeResize after the budget", () => {
		const h = makeHarness();
		whenMeasured(h.opts);
		exhaust(h);
		expect(h.onDeferred).toHaveBeenCalledTimes(1);
		h.setDims({ cols: 100, rows: 30 });
		h.fireResize();
		h.tick();
		expect(h.run).toHaveBeenCalledTimes(1);
	});

	it("cancel stops polling and disposes onRender/observeResize subscriptions", () => {
		const h = makeHarness();
		const cancel = whenMeasured(h.opts);
		exhaust(h);
		cancel();
		expect(h.renderDispose).toHaveBeenCalled();
		expect(h.resizeDispose).toHaveBeenCalled();

		const h2 = makeHarness();
		const cancel2 = whenMeasured(h2.opts);
		h2.tick();
		cancel2();
		h2.setDims({ cols: 80, rows: 24 });
		h2.tick();
		expect(h2.run).not.toHaveBeenCalled();
	});

	it("render and resize firing back to back start exactly one poll chain", () => {
		const h = makeHarness();
		const cancel = whenMeasured(h.opts);
		exhaust(h);
		const requests = h.frames.request.mock.calls.length;
		h.fireRender();
		h.fireResize();
		expect(h.frames.request.mock.calls.length).toBe(requests + 1);
		h.tick();
		expect(h.frames.request.mock.calls.length).toBe(requests + 2);
		cancel();
		const afterCancel = h.frames.request.mock.calls.length;
		h.setDims({ cols: 80, rows: 24 });
		h.tick();
		h.tick();
		expect(h.run).not.toHaveBeenCalled();
		expect(h.frames.request.mock.calls.length).toBe(afterCancel);
		expect(h.pending()).toBe(0);
	});

	it("cancel after run is harmless", () => {
		const h = makeHarness();
		h.setDims({ cols: 80, rows: 24 });
		const cancel = whenMeasured(h.opts);
		h.tick();
		expect(h.run).toHaveBeenCalledTimes(1);
		expect(() => cancel()).not.toThrow();
		expect(h.run).toHaveBeenCalledTimes(1);
	});
});
