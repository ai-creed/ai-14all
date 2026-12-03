import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import type { UsageSnapshot } from "../../../../shared/models/usage.js";
import {
	initialCodexAlertState,
	nextResetDueMs,
	reduceCodexAlerts,
	selectCodexBadges,
	selectRingLevel,
	type CodexBadge,
	type CodexWindow,
} from "../logic/codex-limit-alerts.js";

const MAX_TICK_MS = 60_000;

export function useCodexLimitAlerts(
	snapshot: UsageSnapshot | null,
	enabled: boolean,
): {
	badges: CodexBadge[];
	ring: "warning" | "danger" | null;
	nowMs: number;
	acknowledge(window: CodexWindow): void;
	dismiss(window: CodexWindow): void;
} {
	const [state, dispatch] = useReducer(
		reduceCodexAlerts,
		enabled,
		initialCodexAlertState,
	);
	const [nowMs, setNowMs] = useState(() => Date.now());

	useEffect(() => {
		dispatch({ type: "setEnabled", enabled });
	}, [enabled]);

	// Keyed on snapshot only: re-enabling must not replay the cached snapshot.
	useEffect(() => {
		if (!snapshot) return;
		dispatch({
			type: "reading",
			gauge: snapshot.codexLimits,
			nowMs: Date.now(),
		});
	}, [snapshot]);

	const badges = useMemo(
		() => (enabled ? selectCodexBadges(state) : []),
		[state, enabled],
	);
	const ring = enabled ? selectRingLevel(state) : null;
	const due = enabled ? nextResetDueMs(state) : null;
	const badgeCount = badges.length;

	useEffect(() => {
		if (!enabled || (badgeCount === 0 && due === null)) return;
		const delay =
			due === null
				? MAX_TICK_MS
				: Math.min(Math.max(due - Date.now(), 0), MAX_TICK_MS);
		const id = setTimeout(() => {
			const now = Date.now();
			setNowMs(now);
			dispatch({ type: "tick", nowMs: now });
		}, delay);
		return () => clearTimeout(id);
	}, [enabled, badgeCount, due, nowMs]);

	const acknowledge = useCallback(
		(window: CodexWindow) => dispatch({ type: "acknowledge", window }),
		[],
	);
	const dismiss = useCallback(
		(window: CodexWindow) => dispatch({ type: "dismiss", window }),
		[],
	);

	return { badges, ring, nowMs, acknowledge, dismiss };
}
