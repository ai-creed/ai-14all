// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsProvider } from "../../../../src/app/hooks/use-settings";
import { SettingsDialog } from "../../../../src/features/settings/components/SettingsDialog";
import { UsageStrip } from "../../../../src/features/telemetry/UsageStrip";
import {
	DEFAULT_PERSISTED_SETTINGS,
	type PersistedSettingsV1 as PersistedSettings,
} from "../../../../shared/models/persisted-settings";
import type {
	LimitGauge,
	UsageSnapshot,
} from "../../../../shared/models/usage";

const T = 1_800_000_000_000;
const H = 3_600_000;

function gauge(fivePct: number, fiveReset: number | null): LimitGauge {
	return {
		provider: "codex",
		fiveHour: { percent: fivePct, resetsAtMs: fiveReset },
		weekly: { percent: 0, resetsAtMs: null, used: null, budget: null },
	};
}

const emptyScope = {
	totalTokens: 0,
	byProvider: [],
	rows: [],
	cost: {
		perProvider: {},
		total: 0,
		currency: "USD",
		notional: true,
		unpricedTokens: 0,
	},
};

function snap(fivePct: number, fiveReset: number | null): UsageSnapshot {
	return {
		generatedAtMs: T,
		providers: [],
		scopes: {
			session: emptyScope,
			today: emptyScope,
			week: emptyScope,
			month: emptyScope,
		},
		seriesDaily: [],
		seriesHourly: [],
		codexLimits: gauge(fivePct, fiveReset),
		config: { chipRange: "week", includeUntracked: false },
	} as unknown as UsageSnapshot;
}

function installApi(
	overrides: Partial<PersistedSettings["usageTelemetry"]> = {},
) {
	const initial: PersistedSettings = {
		...DEFAULT_PERSISTED_SETTINGS,
		usageTelemetry: {
			...DEFAULT_PERSISTED_SETTINGS.usageTelemetry,
			...overrides,
		},
	};
	(window as never as Record<string, unknown>).ai14all = {
		settings: {
			initial,
			read: vi.fn().mockResolvedValue({ settings: initial, firstRun: false }),
			write: vi
				.fn()
				.mockImplementation(async (patch) => ({ ...initial, ...patch })),
		},
		events: { onSettingsChanged: vi.fn().mockReturnValue(() => {}) },
		usage: { setChipRange: vi.fn() },
	};
}

function strip(s: UsageSnapshot) {
	return (
		<SettingsProvider>
			<UsageStrip snapshot={s} currentWorktreePath={null} />
		</SettingsProvider>
	);
}

const alerts = () =>
	screen.queryByRole("group", { name: "Codex limit alerts", hidden: true });
const stripEl = () => document.querySelector(".usage-strip") as HTMLElement;

describe("UsageStrip Codex limit alerts", () => {
	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.setSystemTime(T);
		installApi();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("no badge for the first snapshot", () => {
		render(strip(snap(95, T + H)));
		expect(alerts()).toBeNull();
		expect(stripEl()).not.toHaveAttribute("data-limit-alert");
	});

	it("crossing shows a badge and ring", () => {
		const { rerender } = render(strip(snap(50, T + H)));
		rerender(strip(snap(100, T + H)));
		expect(
			screen.getByRole("button", {
				name: "Acknowledge CODEX 5H LIMIT",
				hidden: true,
			}),
		).toBeVisible();
		expect(stripEl()).toHaveAttribute("data-limit-alert", "danger");
	});

	it("badge body opens the popover and acknowledges", async () => {
		const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
		const { rerender } = render(strip(snap(50, T + H)));
		rerender(strip(snap(100, T + H)));
		await user.click(screen.getByText("CODEX 5H LIMIT"));
		expect(document.body.querySelector(".usage-pop")).not.toBeNull();
		expect(stripEl()).not.toHaveAttribute("data-limit-alert");
		expect(alerts()).not.toBeNull();
	});

	it("setting off hides badges and ring", () => {
		installApi({ codexLimitAlerts: false });
		const { rerender } = render(strip(snap(50, T + H)));
		rerender(strip(snap(100, T + H)));
		expect(alerts()).toBeNull();
		expect(stripEl()).not.toHaveAttribute("data-limit-alert");
	});

	it("telemetry off hides badges", () => {
		installApi({ enabled: false });
		const { rerender } = render(strip(snap(50, T + H)));
		rerender(strip(snap(100, T + H)));
		expect(alerts()).toBeNull();
		expect(stripEl()).not.toHaveAttribute("data-limit-alert");
	});
});

describe("UsageStrip live toggles", () => {
	beforeEach(() => {
		// shouldAdvanceTime keeps RTL/user-event async helpers from hanging on faked setTimeout.
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.setSystemTime(T);
		installApi();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each(["usage telemetry", "Codex limit alerts"])(
		"live toggle of %s after an active limit clears state and re-baselines",
		async (label) => {
			const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
			const tree = (s: UsageSnapshot) => (
				<SettingsProvider>
					<UsageStrip snapshot={s} currentWorktreePath={null} />
					<SettingsDialog open onOpenChange={() => {}} />
				</SettingsProvider>
			);
			const { rerender } = render(tree(snap(50, T + H)));
			rerender(tree(snap(100, T + H)));
			expect(
				screen.getByRole("button", {
					name: "Acknowledge CODEX 5H LIMIT",
					hidden: true,
				}),
			).toBeVisible();

			await user.click(screen.getByRole("checkbox", { name: label }));
			expect(alerts()).toBeNull();
			expect(stripEl()).not.toHaveAttribute("data-limit-alert");

			// No new snapshot: advance in steps so the hook's timer reschedules.
			for (let i = 0; i < 120; i++) {
				act(() => {
					vi.advanceTimersByTime(60_000);
				});
			}
			expect(alerts()).toBeNull();

			const same = snap(100, T + H);
			rerender(tree(same));
			await user.click(screen.getByRole("checkbox", { name: label }));
			expect(alerts()).toBeNull();

			// Above threshold in a later window: a fresh baseline stays silent,
			// whereas consuming the cached reading would make this a crossing.
			rerender(tree(snap(85, T + 8 * H)));
			expect(alerts()).toBeNull();

			rerender(tree(snap(100, T + 8 * H)));
			expect(
				screen.getByRole("button", {
					name: "Acknowledge CODEX 5H LIMIT",
					hidden: true,
				}),
			).toBeVisible();
		},
	);
});
