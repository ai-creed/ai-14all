import { z } from "zod";
import {
	RestorePreferenceSchema,
	UsageTelemetrySettingsSchema,
} from "./persisted-workspace-state";

export const ThemeModeSchema = z.enum([
	"light",
	"dark",
	"system",
	"warm",
	"tui",
]);
export const RestoreDepthSchema = z.enum([
	"stateEagerTerminalsLazy",
	"activeOnly",
]);
export const AgentResumeModeSchema = z.enum(["auto", "manual", "off"]);

/** Umbrella §10: host↔relay transport is WSS-only — wss: scheme, no query/fragment. */
export function isValidRelayBaseUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	return url.protocol === "wss:" && url.search === "" && url.hash === "";
}

const RelayBaseUrlSchema = z
	.string()
	.refine((v) => v === "" || isValidRelayBaseUrl(v), {
		message: "relayBaseUrl must be a wss:// URL without query or fragment",
	})
	.transform((v) => v.replace(/\/+$/, ""));

export const PhoneBridgeSettingsSchema = z.object({
	enabled: z.boolean(),
	// Kill switch for the push-wake sender/handlers; the bridge itself stays up.
	pushWakeEnabled: z.boolean().default(true),
	// Live disarm switch for phone→PTY input (pty-input child spec §2).
	// Default ON: granting control:pty-write at pairing is the deliberate,
	// re-pair-gated opt-in; this toggle exists to disarm without unpairing.
	ptyInputEnabled: z.boolean().default(true),
	relayBaseUrl: RelayBaseUrlSchema.default(""),
});

// Range mirrors MIN/MAX_TERMINAL_FONT_SIZE in use-terminal-font-size.ts.
const TerminalFontSizeSchema = z.number().int().min(10).max(20);

const TerminalConfirmSchema = z.object({
	restart: z.boolean().default(true),
	close: z.boolean().default(true),
});

export const PersistedSettingsV1Schema = z.object({
	version: z.literal(1),
	theme: ThemeModeSchema.default("system"),
	terminalFontSize: TerminalFontSizeSchema.default(13),
	restorePreference: RestorePreferenceSchema.default("prompt"),
	restoreDepth: RestoreDepthSchema.default("stateEagerTerminalsLazy"),
	agentResume: AgentResumeModeSchema.default("auto"),
	usageTelemetry: UsageTelemetrySettingsSchema.default({
		enabled: true,
		includeUntracked: false,
		codexLimitAlerts: true,
		chipRange: "week",
		insights: { enabled: true, noticeShown: false },
	}),
	phoneBridge: PhoneBridgeSettingsSchema.default({
		enabled: false,
		pushWakeEnabled: true,
		ptyInputEnabled: true,
		relayBaseUrl: "",
	}),
	terminalConfirm: TerminalConfirmSchema.default({
		restart: true,
		close: true,
	}),
});

export type ThemeMode = z.infer<typeof ThemeModeSchema>;
export type RestoreDepth = z.infer<typeof RestoreDepthSchema>;
export type AgentResumeMode = z.infer<typeof AgentResumeModeSchema>;
export type PersistedSettingsV1 = z.infer<typeof PersistedSettingsV1Schema>;

// Bare (non-`.default()`) mirror of UsageTelemetrySettingsSchema's fields, for
// the same reason the top-level fields below avoid `.default()` (see comment
// below): reusing UsageTelemetrySettingsSchema as-is for the nested
// `usageTelemetry` patch would mean a sub-patch of just `{ enabled: false }`
// re-injects zod's own defaults (`includeUntracked: false`, `chipRange:
// "week"`) as explicit values on parse — verified via a standalone repro —
// silently discarding whatever SettingsService.writeState()'s deep-merge was
// meant to preserve.
const InsightsPatchSchema = z.object({
	enabled: z.boolean().optional(),
	noticeShown: z.boolean().optional(),
});
const UsageTelemetryPatchSchema = z.object({
	enabled: z.boolean().optional(),
	includeUntracked: z.boolean().optional(),
	chipRange: z.enum(["week", "month"]).optional(),
	codexLimitAlerts: z.boolean().optional(),
	insights: InsightsPatchSchema.optional(),
});

const PhoneBridgePatchSchema = z.object({
	enabled: z.boolean().optional(),
	pushWakeEnabled: z.boolean().optional(),
	ptyInputEnabled: z.boolean().optional(),
	relayBaseUrl: RelayBaseUrlSchema.optional(),
});

const TerminalConfirmPatchSchema = z.object({
	restart: z.boolean().optional(),
	close: z.boolean().optional(),
});

// Built from the bare (non-`.default()`) field schemas rather than
// `PersistedSettingsV1Schema.omit({version:true}).partial()`: in zod v4 a
// field's `.default()` resolves on `undefined` input regardless of
// `.optional()`/`.partial()` wrapping order (verified for both `.partial()`
// and `.strict().partial()`), so the omit+partial derivation fills in every
// default instead of leaving unset keys absent. `.strict()` is intentionally
// not applied either — unknown keys (e.g. a stray `version`) are silently
// stripped by the default object mode instead of rejected.
export const SettingsPatchSchema = z.object({
	theme: ThemeModeSchema.optional(),
	terminalFontSize: TerminalFontSizeSchema.optional(),
	restorePreference: RestorePreferenceSchema.optional(),
	restoreDepth: RestoreDepthSchema.optional(),
	agentResume: AgentResumeModeSchema.optional(),
	usageTelemetry: UsageTelemetryPatchSchema.optional(),
	phoneBridge: PhoneBridgePatchSchema.optional(),
	terminalConfirm: TerminalConfirmPatchSchema.optional(),
});
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

export const DEFAULT_PERSISTED_SETTINGS: PersistedSettingsV1 =
	PersistedSettingsV1Schema.parse({ version: 1 });

/** Single source of truth for the phone-bridge feature gate (spec D2). */
export function isPhoneBridgeEnabled(s: PersistedSettingsV1): boolean {
	return s.phoneBridge.enabled;
}

/** Push-wake feature gate (spec Arc B): behind isPhoneBridgeEnabled at runtime. */
export function isPushWakeEnabled(s: PersistedSettingsV1): boolean {
	return s.phoneBridge.pushWakeEnabled;
}

/** PTY-input disarm gate (pty-input child spec §2): default ON; the pairing
 * grant is the opt-in, this is the live disarm switch. */
export function isPtyInputEnabled(s: PersistedSettingsV1): boolean {
	return s.phoneBridge.ptyInputEnabled;
}
