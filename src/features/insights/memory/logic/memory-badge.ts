import type { InsightsMemoryStatusSnapshot } from "../../../../../shared/contracts/commands.js";

export interface MemoryBadge {
	level: "critical" | "warning";
	label: string;
}

/**
 * Badge is hidden while capture is off (acknowledge is disabled then) and
 * only unacknowledged warning/critical findings light it; critical wins.
 */
export function memoryBadgeLabel(
	snapshot: InsightsMemoryStatusSnapshot | null,
): MemoryBadge | null {
	if (!snapshot?.captureOn || !snapshot.status) return null;
	const { critical, warning } = snapshot.status.unacked;
	if (critical > 0) {
		return {
			level: "critical",
			label: `Insights — memory: ${critical} critical ${critical === 1 ? "finding" : "findings"}`,
		};
	}
	if (warning > 0) {
		return {
			level: "warning",
			label: `Insights — memory: ${warning} ${warning === 1 ? "warning" : "warnings"}`,
		};
	}
	return null;
}
