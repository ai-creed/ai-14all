import type { Terminal } from "xterm";

type PrivateViewport = { reset(): void; _ignoreNextScrollEvent?: boolean };

const viewportOf = (term: Terminal): PrivateViewport | undefined =>
	(term as unknown as { _core?: { viewport?: PrivateViewport } })._core
		?.viewport;

// While parked or hidden, Viewport._innerRefresh sets _ignoreNextScrollEvent
// before writing scrollTop, but a display:none element fires no scroll event
// to consume it, so the stale flag would swallow the first wheel scroll after
// show. Call this BEFORE the attach/show fit: if that fit resizes the visible
// terminal, its own scrollTop write re-arms the flag for the event it fires.
// Pinned to xterm@5.3.0.
export function clearStaleScrollIgnore(term: Terminal): void {
	const viewport = viewportOf(term);
	if (viewport) viewport._ignoreNextScrollEvent = false;
}

// Hide or reparent zeroes the DOM scrollTop while xterm's stale _lastScrollTop
// makes syncScrollArea a no-op (Viewport.ts:162). reset() clears that state and
// schedules a refresh on the next animation frame; that deferred _innerRefresh
// writes scrollTop = ydisp × rowHeight (setting the ignore flag) when it
// differs. reset() itself writes nothing. Pinned to xterm@5.3.0.
export function syncViewportFromBuffer(term: Terminal): void {
	viewportOf(term)?.reset();
}
