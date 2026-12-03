import { describe, expect, it } from "vitest";
import type { ProviderRateLimits } from "../../../shared/models/usage.js";
import {
	CODEX_MARKER,
	mergeCodexLimits,
	parseCodexRateLimits,
	parseCodexSessionMeta,
	parseCodexTokenLine,
	parseCodexTurnContext,
	sessionIdFromCodexFile,
} from "../../../services/usage/codex-source.js";

const tokenLine = JSON.stringify({
	timestamp: "2026-05-21T13:37:43.374Z",
	type: "event_msg",
	payload: {
		type: "token_count",
		info: {
			last_token_usage: {
				input_tokens: 19542,
				cached_input_tokens: 6528,
				output_tokens: 257,
				reasoning_output_tokens: 0,
				total_tokens: 19799,
			},
		},
		rate_limits: {
			plan_type: "plus",
			primary: { used_percent: 3, window_minutes: 300, resets_at: 1779378867 },
			secondary: {
				used_percent: 41,
				window_minutes: 10080,
				resets_at: 1779853672,
			},
		},
	},
});

describe("codex parsers", () => {
	it("derives sessionId from filename", () => {
		expect(
			sessionIdFromCodexFile(
				"rollout-2026-05-21T20-37-23-019e4ac1-5145-7150-bb64-7c5199a54342.jsonl",
			),
		).toBe("019e4ac1-5145-7150-bb64-7c5199a54342");
	});
	it("reads cwd from session_meta and turn_context", () => {
		expect(
			parseCodexSessionMeta(
				JSON.stringify({ type: "session_meta", payload: { cwd: "/a" } }),
			),
		).toEqual({ cwd: "/a" });
		expect(
			parseCodexTurnContext(
				JSON.stringify({
					type: "turn_context",
					payload: { model: "gpt-5.5", cwd: "/b" },
				}),
			),
		).toEqual({ model: "gpt-5.5", cwd: "/b" });
	});
	it("parses token_count via last_token_usage delta", () => {
		const e = parseCodexTokenLine(tokenLine, {
			cwd: "/a",
			sessionId: "s1",
			model: "gpt-5.5",
		});
		expect(e).toMatchObject({
			provider: "codex",
			cwd: "/a",
			sessionId: "s1",
			model: "gpt-5.5",
			billable: 19799 - 6528,
			raw: 19799,
		});
	});
	it("returns null when last_token_usage is absent (never sums cumulative)", () => {
		const noDelta = JSON.stringify({
			timestamp: "2026-05-21T13:37:43.374Z",
			type: "event_msg",
			payload: {
				type: "token_count",
				info: { total_token_usage: { total_tokens: 5 } },
			},
		});
		expect(
			parseCodexTokenLine(noDelta, { cwd: "/a", sessionId: "s1", model: "" }),
		).toBeNull();
	});
	it("extracts rate limits with epoch→ms reset", () => {
		const rl = parseCodexRateLimits(tokenLine);
		expect(rl?.planType).toBe("plus");
		expect(rl?.primary).toEqual({
			usedPercent: 3,
			windowMinutes: 300,
			resetsAtMs: 1779378867 * 1000,
		});
		expect(rl?.secondary?.usedPercent).toBe(41);
	});
	it("ignores a rate-limit snapshot with no windows (codex-cli 0.164 'premium' event)", () => {
		// Real shape: emitted alongside the "codex" snapshot once the 5h limit is
		// hit; both windows are null. Treating it as a reading zeroes the gauge.
		const premiumLine = JSON.stringify({
			timestamp: "2026-12-03T08:55:25.861Z",
			type: "event_msg",
			payload: {
				type: "token_count",
				info: null,
				rate_limits: {
					limit_id: "premium",
					limit_name: null,
					primary: null,
					secondary: null,
					credits: { has_credits: false, unlimited: false, balance: "0" },
					plan_type: "plus",
					rate_limit_reached_type: null,
				},
			},
		});
		expect(parseCodexRateLimits(premiumLine)).toBeNull();
	});
	it("keeps a rate-limit snapshot that has only one window", () => {
		const weeklyOnly = JSON.stringify({
			timestamp: "2026-12-03T08:00:00.000Z",
			type: "event_msg",
			payload: {
				type: "token_count",
				rate_limits: {
					plan_type: "plus",
					primary: null,
					secondary: {
						used_percent: 16,
						window_minutes: 10080,
						resets_at: 1796889687,
					},
				},
			},
		});
		const rl = parseCodexRateLimits(weeklyOnly);
		expect(rl?.primary).toBeNull();
		expect(rl?.secondary?.usedPercent).toBe(16);
	});
	describe("mergeCodexLimits", () => {
		const H = 3_600_000;
		const snap = (
			capturedAtMs: number,
			p: [number, number] | null,
			s: [number, number] | null,
		): ProviderRateLimits => ({
			capturedAtMs,
			planType: "plus",
			primary: p && { usedPercent: p[0], windowMinutes: 300, resetsAtMs: p[1] },
			secondary: s && {
				usedPercent: s[0],
				windowMinutes: 10_080,
				resetsAtMs: s[1],
			},
		});
		const T = 1_796_302_887_000;

		it("returns next when there is no previous reading", () => {
			const next = snap(1, [5, T], [10, T + 100 * H]);
			expect(mergeCodexLimits(null, next)).toEqual(next);
		});
		it("keeps the higher reading within the same window, tolerating resets_at jitter, in either order", () => {
			const high = snap(1000, [100, T], [16, T + 100 * H]);
			const lagging = snap(2000, [98, T + 8000], [15, T + 100 * H + 1000]);
			for (const rl of [
				mergeCodexLimits(high, lagging),
				mergeCodexLimits(lagging, high),
			]) {
				expect(rl.primary?.usedPercent).toBe(100);
				expect(rl.secondary?.usedPercent).toBe(16);
				expect(rl.capturedAtMs).toBe(2000);
			}
		});
		it("lets a newer window win even with a lower reading", () => {
			const old = snap(1000, [100, T], [16, T + 100 * H]);
			const reset = snap(2000, [3, T + 5 * H], [16, T + 100 * H]);
			expect(mergeCodexLimits(old, reset).primary?.usedPercent).toBe(3);
			expect(mergeCodexLimits(reset, old).primary?.usedPercent).toBe(3);
		});
		it("keeps a window that the other snapshot lacks", () => {
			const both = snap(1000, [100, T], [16, T + 100 * H]);
			const weeklyOnly = snap(2000, null, [17, T + 100 * H]);
			const rl = mergeCodexLimits(both, weeklyOnly);
			expect(rl.primary?.usedPercent).toBe(100);
			expect(rl.secondary?.usedPercent).toBe(17);
		});
	});
	it("marker matches token_count lines", () => {
		expect(tokenLine.includes(CODEX_MARKER)).toBe(true);
	});
});
