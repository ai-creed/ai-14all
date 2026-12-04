import type { CodexBadge, CodexWindow } from "./codex-limit-alerts.js";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const WINDOW_NAME: Record<CodexWindow, string> = {
	fiveHour: "CODEX 5H",
	weekly: "CODEX WEEK",
};

// Fixed English output (not toLocaleTimeString) so the badge copy is exact.
export function formatResetClock(
	resetsAtMs: number,
	window: CodexWindow,
): string {
	const d = new Date(resetsAtMs);
	const hours = d.getHours();
	const minutes = d.getMinutes();
	const hour12 = hours % 12 === 0 ? 12 : hours % 12;
	const mm = minutes === 0 ? "" : `:${String(minutes).padStart(2, "0")}`;
	const clock = `${hour12}${mm}${hours < 12 ? "am" : "pm"}`;
	return window === "weekly" ? `${WEEKDAYS[d.getDay()]} ${clock}` : clock;
}

export function formatResetAgo(resetAtMs: number, nowMs: number): string {
	const diff = nowMs - resetAtMs;
	if (diff < MINUTE_MS) return "just now";
	if (diff < HOUR_MS) return `${Math.floor(diff / MINUTE_MS)}m ago`;
	if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)}h ago`;
	return `${Math.floor(diff / DAY_MS)}d ago`;
}

export function badgeCopy(
	b: CodexBadge,
	nowMs: number,
): {
	label: string;
	meta: string;
	actionName: string;
	actionTitle: "Dismiss" | "Acknowledge";
} {
	const name = WINDOW_NAME[b.window];
	switch (b.kind) {
		case "warning": {
			const label = `${name} 80%`;
			return {
				label,
				meta: `resets ${formatResetClock(b.resetsAtMs, b.window)}`,
				actionName: `Dismiss ${label}`,
				actionTitle: "Dismiss",
			};
		}
		case "limit": {
			const label = `${name} LIMIT`;
			return {
				label,
				meta: `resets ${formatResetClock(b.resetsAtMs, b.window)}`,
				actionName: `Acknowledge ${label}`,
				actionTitle: "Acknowledge",
			};
		}
		case "reset":
			return {
				label: name,
				meta: `reset ${formatResetAgo(b.resetAtMs, nowMs)}`,
				actionName: `Dismiss ${name} reset`,
				actionTitle: "Dismiss",
			};
	}
}

// Screen-reader status text for a newly shown badge; a reset leaves out its
// age so the message stays fixed while the badge ages.
export function badgeAnnouncement(b: CodexBadge): string {
	const { label, meta } = badgeCopy(b, 0);
	return b.kind === "reset" ? `${label} reset` : `${label}, ${meta}`;
}
