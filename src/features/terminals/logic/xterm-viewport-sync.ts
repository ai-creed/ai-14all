import type { Terminal } from "xterm";

type PrivateViewport = { reset(): void; _ignoreNextScrollEvent?: boolean };

// Hide or reparent zeroes the DOM scrollTop while xterm's stale _lastScrollTop
// makes syncScrollArea a no-op (Viewport.ts:162); reset() resyncs from the buffer.
// While hidden, syncScrollArea also sets _ignoreNextScrollEvent before assigning
// scrollTop, but a display:none element fires no scroll event to consume it, so
// the stale flag would swallow the first wheel scroll after show. Clear it; the
// reset's own scrollTop write re-sets it when it does fire an event.
// Pinned to xterm@5.3.0.
export function syncViewportFromBuffer(term: Terminal): void {
	const viewport = (
		term as unknown as { _core?: { viewport?: PrivateViewport } }
	)._core?.viewport;
	if (!viewport) return;
	viewport._ignoreNextScrollEvent = false;
	viewport.reset();
}
