// xterm probes a 2D canvas context at module load (Color.ts), so this stub must
// be evaluated before "xterm" is first imported. jsdom has no canvas: returning
// null is what it does anyway, minus the "Not implemented" console noise.
export function installCanvasStub(): void {
	if (typeof HTMLCanvasElement === "undefined") return;
	HTMLCanvasElement.prototype.getContext = (() =>
		null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

installCanvasStub();
