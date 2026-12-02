import { useEffect, useState } from "react";
import type { InsightsMemoryStatusSnapshot } from "../../../../../shared/contracts/commands.js";

/** Subscribes first, then pulls, so a push landing mid-pull is not lost. */
export function useMemoryStatus(): InsightsMemoryStatusSnapshot | null {
	const [snapshot, setSnapshot] = useState<InsightsMemoryStatusSnapshot | null>(
		null,
	);

	useEffect(() => {
		const memory = window.ai14all?.insights?.memory;
		if (!memory) return undefined;
		let pushed = false;
		let cancelled = false;
		const off = memory.onStatus((next) => {
			pushed = true;
			setSnapshot(next);
		});
		void memory
			.getStatus()
			.then((next) => {
				if (!cancelled && !pushed) setSnapshot(next);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			off();
		};
	}, []);

	return snapshot;
}
