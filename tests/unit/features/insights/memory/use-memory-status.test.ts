import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryBadgeLabel } from "../../../../../src/features/insights/memory/logic/memory-badge.js";
import { useMemoryStatus } from "../../../../../src/features/insights/memory/hooks/use-memory-status.js";
import type { InsightsMemoryStatusSnapshot } from "../../../../../shared/contracts/commands.js";

function snap(
	over: {
		captureOn?: boolean;
		level?: "critical" | "warning" | null;
		unacked?: { critical: number; warning: number };
	} = {},
): InsightsMemoryStatusSnapshot {
	return {
		captureOn: over.captureOn ?? true,
		status: {
			level: over.level ?? null,
			unacked: over.unacked ?? { critical: 0, warning: 0 },
			open: { critical: 0, warning: 0, notice: 0 },
		},
	};
}

describe("useMemoryStatus", () => {
	let push: ((s: InsightsMemoryStatusSnapshot) => void) | null = null;
	const off = vi.fn();
	const getStatus = vi.fn();

	beforeEach(() => {
		push = null;
		off.mockReset();
		getStatus.mockReset();
		(window as unknown as { ai14all: unknown }).ai14all = {
			insights: {
				memory: {
					getStatus,
					onStatus: (l: (s: InsightsMemoryStatusSnapshot) => void) => {
						push = l;
						return off;
					},
				},
			},
		};
	});

	afterEach(() => {
		delete (window as unknown as { ai14all?: unknown }).ai14all;
	});

	it("is null until pulled, then reflects the pull and later pushes", async () => {
		getStatus.mockResolvedValue(snap({ level: "warning" }));
		const { result, unmount } = renderHook(() => useMemoryStatus());
		expect(push).not.toBeNull();
		expect(result.current).toBeNull();
		await waitFor(() => expect(result.current?.status?.level).toBe("warning"));
		act(() => push?.(snap({ level: "critical" })));
		expect(result.current?.status?.level).toBe("critical");
		unmount();
		expect(off).toHaveBeenCalled();
	});

	it("stays null when the api is absent", () => {
		delete (window as unknown as { ai14all?: unknown }).ai14all;
		const { result } = renderHook(() => useMemoryStatus());
		expect(result.current).toBeNull();
	});
});

describe("memoryBadgeLabel", () => {
	it("is null for notice-only", () => {
		expect(memoryBadgeLabel(snap())).toBeNull();
	});
	it("labels a single warning", () => {
		expect(
			memoryBadgeLabel(
				snap({ level: "warning", unacked: { critical: 0, warning: 1 } }),
			),
		).toEqual({ level: "warning", label: "Insights — memory: 1 warning" });
	});
	it("pluralises warnings", () => {
		expect(
			memoryBadgeLabel(
				snap({ level: "warning", unacked: { critical: 0, warning: 3 } }),
			)?.label,
		).toBe("Insights — memory: 3 warnings");
	});
	it("critical beats warning and pluralises", () => {
		const s = snap({ level: "critical", unacked: { critical: 1, warning: 2 } });
		expect(memoryBadgeLabel(s)).toEqual({
			level: "critical",
			label: "Insights — memory: 1 critical finding",
		});
		expect(
			memoryBadgeLabel(
				snap({ level: "critical", unacked: { critical: 2, warning: 0 } }),
			)?.label,
		).toBe("Insights — memory: 2 critical findings");
	});
	it("is null when capture is off", () => {
		expect(
			memoryBadgeLabel(
				snap({
					captureOn: false,
					level: "critical",
					unacked: { critical: 1, warning: 0 },
				}),
			),
		).toBeNull();
	});
	it("is null when status is null", () => {
		expect(memoryBadgeLabel({ captureOn: true, status: null })).toBeNull();
		expect(memoryBadgeLabel(null)).toBeNull();
	});
});
