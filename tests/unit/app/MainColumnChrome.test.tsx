// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { MainColumnChrome } from "../../../src/app/components/MainColumnChrome";
import type { InsightsMemoryStatusSnapshot } from "../../../shared/contracts/commands";

type ChromeProps = ComponentProps<typeof MainColumnChrome>;

vi.mock("../../../src/features/workspace/components/SessionChipBar", () => ({
	SessionChipBar: ({ plugins }: { plugins: ReactNode }) => <div>{plugins}</div>,
}));
vi.mock("../../../src/app/components/PhoneBridgeEntryButton", () => ({
	PhoneBridgeEntryButton: () => null,
}));

function stubMemory(snapshot: InsightsMemoryStatusSnapshot) {
	const getStatus = vi.fn().mockResolvedValue(snapshot);
	(window as unknown as { ai14all: unknown }).ai14all = {
		insights: {
			memory: {
				getStatus,
				onStatus: vi.fn().mockReturnValue(() => {}),
			},
		},
	};
	return getStatus;
}

function snapshot(
	unacked: { warning: number; critical: number; notice: number },
	captureOn = true,
): InsightsMemoryStatusSnapshot {
	return {
		captureOn,
		status: { unacked },
	} as unknown as InsightsMemoryStatusSnapshot;
}

function renderChrome(extra: { onOpenInsightsMemory?: () => void } = {}) {
	const onOpenInsights = vi.fn();
	const props = {
		downloadingBannerInfo: null,
		downloadedBannerInfo: null,
		onRestartUpdate: vi.fn(),
		onLaterUpdate: vi.fn(),
		chipBarRef: { current: null },
		activeWorktree: { id: "w1", label: "w", branchName: "b", path: "/p" },
		activeSession: { title: "t", note: "" },
		activeSummary: null,
		changedFileCount: 0,
		activeWorkspaceId: "ws1",
		setSidebarCollapsed: vi.fn(),
		setPendingRename: vi.fn(),
		openReview: vi.fn(),
		openCommandPalette: vi.fn(),
		dispatch: vi.fn(),
		noteSheetOpen: false,
		setNoteSheetOpen: vi.fn(),
		filesOverlayOpen: false,
		setFilesOverlayOpen: vi.fn(),
		trackedFilesLoader: vi.fn(),
		gitStatusMap: new Map(),
		shortcutsHelpOpen: false,
		setShortcutsHelpOpen: vi.fn(),
		appPlatform: "darwin",
		openWorktreePaths: [],
		onOpenPlugins: vi.fn(),
		onOpenPhoneBridge: vi.fn(),
		onOpenInsights,
		...extra,
	};
	render(<MainColumnChrome {...(props as unknown as ChromeProps)} />);
	return { onOpenInsights };
}

afterEach(() => {
	(window as unknown as { ai14all?: unknown }).ai14all = undefined;
});

describe("MainColumnChrome insights chip memory badge", () => {
	it("shows no dot when only notices are unacknowledged", async () => {
		const getStatus = stubMemory(
			snapshot({ warning: 0, critical: 0, notice: 4 }),
		);
		renderChrome();
		await waitFor(() => expect(getStatus).toHaveBeenCalled());
		await act(async () => {});
		const chip = screen.getByTestId("insights-entry-button");
		expect(chip).toHaveAttribute("title", "Insights dashboard");
		expect(chip.querySelector(".insights-entry-button__dot")).toBeNull();
	});

	it("shows a warning dot with an aria-label", async () => {
		stubMemory(snapshot({ warning: 2, critical: 0, notice: 0 }));
		renderChrome();
		const chip = await screen.findByLabelText("Insights — memory: 2 warnings");
		const dot = chip.querySelector(".insights-entry-button__dot");
		expect(dot).toHaveAttribute("data-level", "warning");
		expect(chip).toHaveAttribute("title", "Insights — memory: 2 warnings");
	});

	it("opens the memory tab when the dot is showing", async () => {
		stubMemory(snapshot({ warning: 0, critical: 1, notice: 0 }));
		const onOpenInsightsMemory = vi.fn();
		const { onOpenInsights } = renderChrome({ onOpenInsightsMemory });
		fireEvent.click(
			await screen.findByLabelText("Insights — memory: 1 critical finding"),
		);
		expect(onOpenInsightsMemory).toHaveBeenCalledTimes(1);
		expect(onOpenInsights).not.toHaveBeenCalled();
	});

	it("falls back to onOpenInsights when the dot shows without onOpenInsightsMemory", async () => {
		stubMemory(snapshot({ warning: 1, critical: 0, notice: 0 }));
		const { onOpenInsights } = renderChrome();
		fireEvent.click(
			await screen.findByLabelText("Insights — memory: 1 warning"),
		);
		expect(onOpenInsights).toHaveBeenCalledTimes(1);
	});
});
