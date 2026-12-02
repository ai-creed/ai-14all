import { useCallback, useState } from "react";

export type InsightsInitialView = "memory" | undefined;

/**
 * Open state of the insights overlay. Only the memory badge opens it on the
 * memory view; every other open path starts on the default view, so one badge
 * click never makes the memory tab sticky.
 */
export function useInsightsOverlayState() {
	const [open, setOpen] = useState(false);
	const [initialView, setInitialView] =
		useState<InsightsInitialView>(undefined);
	// Bumped on every badge -> overlay route; keys the overlay so a request
	// while it is already open remounts it on the memory view.
	const [viewRequest, setViewRequest] = useState(0);

	const openDashboard = useCallback(() => {
		setInitialView(undefined);
		setOpen(true);
	}, []);

	const openMemoryView = useCallback(() => {
		setInitialView("memory");
		setViewRequest((n) => n + 1);
		setOpen(true);
	}, []);

	const close = useCallback(() => setOpen(false), []);

	return {
		open,
		initialView,
		viewRequest,
		openDashboard,
		openMemoryView,
		close,
	};
}
