import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useInsightsOverlayState } from "../../../../../src/features/insights/memory/hooks/use-insights-overlay-state.js";

describe("useInsightsOverlayState", () => {
	it("opens the memory view and bumps the view request", () => {
		const { result } = renderHook(() => useInsightsOverlayState());
		expect(result.current.open).toBe(false);
		act(() => result.current.openMemoryView());
		expect(result.current).toMatchObject({
			open: true,
			initialView: "memory",
			viewRequest: 1,
		});
	});

	it("a plain open after a memory open starts on the default view", () => {
		const { result } = renderHook(() => useInsightsOverlayState());
		act(() => result.current.openMemoryView());
		act(() => result.current.close());
		expect(result.current.open).toBe(false);
		act(() => result.current.openDashboard());
		expect(result.current.open).toBe(true);
		expect(result.current.initialView).toBeUndefined();
	});
});
