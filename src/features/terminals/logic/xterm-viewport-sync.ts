import type { Terminal } from "xterm";

// Hide or reparent zeroes the DOM scrollTop while xterm's stale _lastScrollTop
// makes syncScrollArea a no-op (Viewport.ts:162); reset() resyncs from the buffer.
// Pinned to xterm@5.3.0.
export function syncViewportFromBuffer(term: Terminal): void {
	(
		term as unknown as { _core?: { viewport?: { reset(): void } } }
	)._core?.viewport?.reset();
}
