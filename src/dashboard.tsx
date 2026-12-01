// Second renderer entry (electron.vite.config.ts renderer input map) for the
// detached insights window (design spec §2 decision 4): a standalone root
// that renders the SAME `InsightsDashboard` surface the main window's
// overlay uses, with host="window" so the titlebar/reattach affordance
// renders instead of the overlay's detach/close actions.
import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { InsightsDashboard } from "./features/insights/InsightsDashboard";
import { useMemoryStatus } from "./features/insights/memory/hooks/use-memory-status";
import { useRendererMemoryReporter } from "./features/insights/memory/hooks/use-renderer-memory-reporter";
import { loadWorkspaceIndex } from "./features/insights/workspaceIndex";
import type { WorkspaceIndex } from "./features/insights/workspaceRows";
import { useTheme } from "./lib/use-theme";
// All app CSS flows through the single cascade authority (src/main.tsx does
// the same import) — see src/styles/index.css and
// docs/shared/styling-architecture.md.
import "./styles/index.css";

// Subscribed at module top level so a view pushed on did-finish-load (before
// React mounts) is buffered instead of dropped; DashboardRoot seeds from it.
let bufferedView: "memory" | undefined;
const viewListeners = new Set<(view: "memory") => void>();
window.ai14all?.insights?.onShowView((view) => {
	bufferedView = view;
	for (const listener of viewListeners) listener(view);
});

function DashboardRoot() {
	// Same call pattern as the main shell's tree (src/main.tsx -> App): applies
	// data-theme synchronously on first render and keeps it converged with
	// settings/menu changes, so the detached window never flashes the wrong
	// palette or drifts from the main window's theme.
	useTheme();
	const [workspaces, setWorkspaces] = useState<WorkspaceIndex>([]);
	const [processSessions, setProcessSessions] = useState<
		Array<{ id: string; label: string }>
	>([]);
	const [view, setView] = useState<"memory" | undefined>(bufferedView);
	useEffect(() => {
		void loadWorkspaceIndex().then(setWorkspaces);
		// Plan decision 8: this window has no live state, so labels come from
		// the persisted restore snapshots.
		void window.ai14all.workspace
			.readRestoreState()
			.then((state) =>
				setProcessSessions(
					state.workspaces.flatMap((w) =>
						w.snapshot.worktreeSessions.flatMap((ws) => ws.processSessions),
					),
				),
			)
			.catch(() => {});
	}, []);
	useEffect(() => {
		viewListeners.add(setView);
		setView(bufferedView);
		return () => {
			viewListeners.delete(setView);
		};
	}, []);
	const processLabels = useMemo(
		() => Object.fromEntries(processSessions.map((s) => [s.id, s.label])),
		[processSessions],
	);
	const status = useMemoryStatus();
	useRendererMemoryReporter(
		() => ({ entries: null, expected: null }),
		status?.captureOn === true,
	);
	return (
		<InsightsDashboard
			host="window"
			initialView={view}
			processLabels={processLabels}
			workspaces={workspaces} // AC5: the detached host seeds the SAME registry rows as the overlay
			onReattach={() => void window.ai14all.insights.reattach()}
			onClose={() => window.close()}
			onDetach={() => {}}
			onOpenSettings={() => {}}
		/>
	);
}

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("Root element not found");
createRoot(rootEl).render(<DashboardRoot />);
