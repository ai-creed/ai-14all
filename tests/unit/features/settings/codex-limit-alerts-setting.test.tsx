import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "../../../../src/features/settings/components/SettingsDialog";
import { SettingsProvider } from "../../../../src/app/hooks/use-settings";
import { DEFAULT_PERSISTED_SETTINGS } from "../../../../shared/models/persisted-settings";

const api = {
	settings: {
		initial: DEFAULT_PERSISTED_SETTINGS,
		read: vi.fn(),
		write: vi.fn(),
	},
	events: { onSettingsChanged: vi.fn().mockReturnValue(() => {}) },
};

beforeEach(() => {
	api.settings.read.mockResolvedValue({
		settings: DEFAULT_PERSISTED_SETTINGS,
		firstRun: false,
	});
	api.settings.write.mockImplementation(async (patch) => ({
		...DEFAULT_PERSISTED_SETTINGS,
		...patch,
	}));
	api.settings.write.mockClear();
	(window as never as Record<string, unknown>).ai14all = api;
});

describe("Codex limit alerts setting", () => {
	it("Codex limit alerts checkbox is checked by default and writes the merged usageTelemetry", async () => {
		render(
			<SettingsProvider>
				<SettingsDialog open onOpenChange={() => {}} />
			</SettingsProvider>,
		);
		const box = screen.getByLabelText("Codex limit alerts");
		expect(box).toBeChecked();
		await userEvent.click(box);
		expect(api.settings.write).toHaveBeenCalledWith({
			usageTelemetry: {
				...DEFAULT_PERSISTED_SETTINGS.usageTelemetry,
				codexLimitAlerts: false,
			},
		});
	});
});
