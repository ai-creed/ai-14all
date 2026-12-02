import { describe, expect, it, vi } from "vitest";
import {
	INSIGHTS_TEST_CHANNEL,
	buildInsightsTestBridge,
} from "../../../shared/models/insights-test-seam.js";

describe("buildInsightsTestBridge memory seams", () => {
	it("is undefined without the E2E flag and never touches the channel", () => {
		const invoke = vi.fn();
		expect(buildInsightsTestBridge({}, invoke)).toBeUndefined();
		expect(invoke).not.toHaveBeenCalled();
	});

	it("memorySample invokes the seam channel with type memorySample", async () => {
		const invoke = vi.fn().mockResolvedValue({ ok: true });
		const bridge = buildInsightsTestBridge({ AI14ALL_E2E: "1" }, invoke);
		await expect(bridge!.memorySample()).resolves.toEqual({ ok: true });
		expect(invoke).toHaveBeenCalledWith(INSIGHTS_TEST_CHANNEL, {
			type: "memorySample",
		});
	});

	it("seedMemoryFinding invokes the seam channel with type seedMemoryFinding", async () => {
		const invoke = vi.fn().mockResolvedValue({ ok: true });
		const bridge = buildInsightsTestBridge({ AI14ALL_E2E: "1" }, invoke);
		await expect(bridge!.seedMemoryFinding()).resolves.toEqual({ ok: true });
		expect(invoke).toHaveBeenCalledWith(INSIGHTS_TEST_CHANNEL, {
			type: "seedMemoryFinding",
		});
	});
});
