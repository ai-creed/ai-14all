import { describe, expect, it } from "vitest";
import {
	badgeCopy,
	formatResetAgo,
	formatResetClock,
} from "../../../../src/features/telemetry/logic/codex-alert-format";

const H = 3_600_000;
// Local-time instants: vitest workers do not reliably honour process.env.TZ.
const EVENING = new Date(2026, 11, 7, 20, 10).getTime(); // Mon 7 Dec 2026, 8:10pm
const MONDAY_7AM = new Date(2026, 11, 7, 7, 0).getTime();
const AFTER_MIDNIGHT = new Date(2026, 11, 7, 0, 5).getTime();
const NOON = new Date(2026, 11, 7, 12, 0).getTime();

describe("formatResetClock", () => {
	it("formats the 5h reset as a clock time", () => {
		expect(formatResetClock(EVENING, "fiveHour")).toBe("8:10pm");
	});

	it("prefixes the weekly reset with the weekday and drops :00", () => {
		expect(formatResetClock(MONDAY_7AM, "weekly")).toBe("Mon 7am");
	});

	it("renders midnight and noon hours as 12", () => {
		expect(formatResetClock(AFTER_MIDNIGHT, "fiveHour")).toBe("12:05am");
		expect(formatResetClock(NOON, "fiveHour")).toBe("12pm");
	});
});

describe("formatResetAgo", () => {
	it("buckets elapsed time", () => {
		expect(formatResetAgo(EVENING, EVENING + 30_000)).toBe("just now");
		expect(formatResetAgo(EVENING, EVENING + 12 * 60_000)).toBe("12m ago");
		expect(formatResetAgo(EVENING, EVENING + 2 * H)).toBe("2h ago");
		expect(formatResetAgo(EVENING, EVENING + 26 * H)).toBe("1d ago");
	});

	it("treats a future reset as just now", () => {
		expect(formatResetAgo(EVENING, EVENING - 60_000)).toBe("just now");
	});
});

describe("badgeCopy", () => {
	it("warning badges are dismissible", () => {
		expect(
			badgeCopy(
				{ window: "fiveHour", kind: "warning", resetsAtMs: EVENING },
				EVENING - H,
			),
		).toEqual({
			label: "CODEX 5H 80%",
			meta: "resets 8:10pm",
			actionName: "Dismiss CODEX 5H 80%",
			actionTitle: "Dismiss",
		});
		expect(
			badgeCopy(
				{ window: "weekly", kind: "warning", resetsAtMs: MONDAY_7AM },
				MONDAY_7AM - H,
			),
		).toEqual({
			label: "CODEX WEEK 80%",
			meta: "resets Mon 7am",
			actionName: "Dismiss CODEX WEEK 80%",
			actionTitle: "Dismiss",
		});
	});

	it("limit badges are acknowledged", () => {
		expect(
			badgeCopy(
				{
					window: "fiveHour",
					kind: "limit",
					resetsAtMs: EVENING,
					acknowledged: false,
				},
				EVENING - H,
			),
		).toEqual({
			label: "CODEX 5H LIMIT",
			meta: "resets 8:10pm",
			actionName: "Acknowledge CODEX 5H LIMIT",
			actionTitle: "Acknowledge",
		});
		expect(
			badgeCopy(
				{
					window: "weekly",
					kind: "limit",
					resetsAtMs: MONDAY_7AM,
					acknowledged: true,
				},
				MONDAY_7AM - H,
			),
		).toEqual({
			label: "CODEX WEEK LIMIT",
			meta: "resets Mon 7am",
			actionName: "Acknowledge CODEX WEEK LIMIT",
			actionTitle: "Acknowledge",
		});
	});

	it("reset badges show elapsed time and dismiss the reset", () => {
		expect(
			badgeCopy(
				{ window: "fiveHour", kind: "reset", resetAtMs: EVENING },
				EVENING + 12 * 60_000,
			),
		).toEqual({
			label: "CODEX 5H",
			meta: "reset 12m ago",
			actionName: "Dismiss CODEX 5H reset",
			actionTitle: "Dismiss",
		});
		expect(
			badgeCopy(
				{ window: "weekly", kind: "reset", resetAtMs: EVENING },
				EVENING + 2 * H,
			),
		).toEqual({
			label: "CODEX WEEK",
			meta: "reset 2h ago",
			actionName: "Dismiss CODEX WEEK reset",
			actionTitle: "Dismiss",
		});
	});
});
