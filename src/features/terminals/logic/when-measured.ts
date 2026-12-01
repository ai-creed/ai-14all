export const MEASURE_FRAME_BUDGET = 120;

export type FrameScheduler = {
	request(cb: () => void): number;
	cancel(id: number): void;
};

export type WhenMeasuredOptions = {
	proposeDimensions: () => { cols: number; rows: number } | undefined;
	onRender: (cb: () => void) => { dispose(): void };
	observeResize: (cb: () => void) => () => void;
	frames: FrameScheduler;
	onDeferred: () => void;
	run: () => void;
};

export function whenMeasured(opts: WhenMeasuredOptions): () => void {
	let cancelled = false;
	let done = false;
	let deferredReported = false;
	let frameId: number | undefined;
	let frameCount = 0;
	let disposeRender: (() => void) | undefined;
	let disposeResize: (() => void) | undefined;

	const disposeSubscriptions = () => {
		disposeRender?.();
		disposeResize?.();
		disposeRender = undefined;
		disposeResize = undefined;
	};

	const isReady = () => {
		const dims = opts.proposeDimensions();
		return dims !== undefined && dims.cols > 0 && dims.rows > 0;
	};

	const poll = () => {
		frameId = undefined;
		if (cancelled || done) return;
		if (isReady()) {
			done = true;
			opts.run();
			return;
		}
		frameCount += 1;
		if (frameCount >= MEASURE_FRAME_BUDGET) {
			exhausted();
			return;
		}
		frameId = opts.frames.request(poll);
	};

	const rearm = () => {
		if (cancelled || done) return;
		disposeSubscriptions();
		frameCount = 0;
		frameId = opts.frames.request(poll);
	};

	const exhausted = () => {
		if (!deferredReported) {
			deferredReported = true;
			opts.onDeferred();
		}
		const render = opts.onRender(rearm);
		disposeRender = () => render.dispose();
		disposeResize = opts.observeResize(rearm);
	};

	frameId = opts.frames.request(poll);

	return () => {
		cancelled = true;
		if (frameId !== undefined) {
			opts.frames.cancel(frameId);
			frameId = undefined;
		}
		disposeSubscriptions();
	};
}
