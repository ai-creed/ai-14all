/**
 * E2E acceptance for terminal-ux-hardening (spec §8):
 * provider glyph, confirm dialogs (close vs restart semantics),
 * don't-ask-again + settings re-arm, data-focus, TUI border exemption.
 */
import {
	test,
	expect,
	_electron as electron,
	type ElectronApplication,
	type Page,
} from "@playwright/test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTestRepo, type TestRepo } from "./fixtures/create-test-repo";
import { closeApp } from "./fixtures/close-app";
import {
	closeFilesOverlay,
	openFilesOverlayViaShortcut,
} from "./helpers/files-overlay";

let app: ElectronApplication;
let page: Page;
let repo: TestRepo;
let userDataDir: string;

test.beforeAll(async () => {
	// createTestRepo() is synchronous (returns { repoPath, worktreePath,
	// cleanup }) and exposes no `registerWorkspace` helper — that method
	// doesn't exist on the real fixture. Registration is done inline below,
	// mirroring session-attention.spec.ts's beforeAll exactly: launch against
	// the built main entry (electron-vite output, not the project root),
	// drive the real Browse -> Load flow (AI14ALL_E2E_PICK_PATH auto-fills the
	// repo picker so "Browse" needs no OS file dialog), then select "main".
	repo = createTestRepo();
	userDataDir = realpathSync(mkdtempSync(join(tmpdir(), "slot-chrome-")));
	app = await electron.launch({
		args: ["out/main/index.js"],
		env: {
			...process.env,
			AI14ALL_E2E: "1",
			AI14ALL_E2E_PICK_PATH: repo.repoPath,
			AI14ALL_USER_DATA_PATH: userDataDir,
		},
	});
	page = await app.firstWindow({ timeout: 60_000 });

	await page.getByRole("button", { name: "Browse" }).click();
	await expect(page.locator("#repo-path")).toHaveValue(repo.repoPath);
	await page.getByRole("button", { name: "Load" }).click();
	const nav = page.getByRole("navigation", { name: "Worktree sessions" });
	await expect(nav.getByRole("button", { name: /main/i })).toBeVisible({
		timeout: 15_000,
	});
	await nav.getByRole("button", { name: /main/i }).click();
	await expect(page.getByTestId("shell-layout")).toBeVisible({
		timeout: 15_000,
	});
}, 90_000);

test.afterAll(async () => {
	await closeApp(app);
	rmSync(userDataDir, { recursive: true, force: true });
	repo.cleanup();
});

/**
 * Wait for slot 0's process to settle into "running" (data-status on
 * slot-badge-0, TerminalPanel.tsx). `requestSlotAction` only shows a confirm
 * dialog when `process.status === "running"`, so a freshly started or freshly
 * restarted shell that has not yet reported "running" would bypass the gate.
 * That start transition is an ordinary timing window this poll outlasts.
 *
 * The old, PERMANENT failure mode — a restart's OLD terminal session firing a
 * delayed exit that got misattributed to the rebound process, sticking its
 * status at "exited" so no wait could recover it — is fixed reducer-side: the
 * exit action now carries `onlyIfTerminalSessionId`, and the reducer drops it
 * when the process has already been rebound to a new session. Settle before any
 * subsequent slot action that expects confirm-dialog behavior.
 */
async function waitForSlotRunning(slotIndex = 0): Promise<void> {
	await expect(page.getByTestId(`slot-badge-${slotIndex}`)).toHaveAttribute(
		"data-status",
		"running",
		{ timeout: 15_000 },
	);
}

/**
 * Start a plain shell in slot 0. Tolerant of BOTH a genuinely empty slot (the
 * `slot-cta-0` launcher is clicked) and a slot the app already auto-populated
 * before the test could act: `useDefaultShellOnEmptyWorktree` auto-launches a
 * default ad-hoc shell into an empty worktree's slot 0 exactly once, UNLESS an
 * agent CLI is detected on PATH (spec §2) — in that case it leaves the slot
 * empty for an intentional CTA choice instead. Whether that resolves true or
 * false depends on the host running the suite (agent CLI on PATH or not), so
 * this only asserts the OUTCOME both tests actually depend on (slot 0 ends up
 * populated with a running, provider-less shell) rather than which control
 * path got it there.
 */
async function startShellInSlot0() {
	const cta = page.getByTestId("slot-cta-0");
	if (await cta.isVisible().catch(() => false)) {
		await cta.click();
	}
	await expect(page.getByTestId("slot-restart-0")).toBeVisible();
	await waitForSlotRunning();
}

async function slotSessionId(): Promise<string | null> {
	return page
		.locator('[data-testid="slot-0"] [data-terminal-session-id]')
		.getAttribute("data-terminal-session-id");
}

/** Send input via the backend bridge; false when the session isn't ready. */
async function trySendInput(sessionId: string, data: string): Promise<boolean> {
	return page.evaluate(
		async (args) => {
			try {
				await (
					window as never as {
						ai14all: {
							terminals: {
								sendInput: (id: string, d: string) => Promise<void>;
							};
						};
					}
				).ai14all.terminals.sendInput(args.sessionId, args.data);
				return true;
			} catch {
				return false;
			}
		},
		{ sessionId, data },
	);
}

/**
 * Turn slot 0's shell into a "claude" agent via its OSC window title.
 *
 * A freshly-spawned shell's prompt is not ready instantly, so a single early
 * one-shot `printf` is echoed verbatim instead of executed (documented in
 * session-attention.spec.ts's setProviderViaOscTitle helper). Re-send the
 * bare OSC through the verified backend input path until the STICKY provider
 * glyph appears — provider detection pins on first label match and survives
 * the prompt redraw, so the glyph is the durable signal. No fixed sleeps.
 */
async function becomeClaudeAgent(): Promise<void> {
	const sessionId = await slotSessionId();
	expect(sessionId).not.toBeNull();
	const glyph = page.getByTestId("provider-logo-claude");
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const sent = await trySendInput(
			sessionId as string,
			"printf '\\033]0;claude\\007'\n",
		);
		if (!sent) {
			await page.waitForTimeout(250);
			continue;
		}
		if (await glyph.isVisible({ timeout: 3_000 }).catch(() => false)) return;
	}
	await expect(glyph).toBeVisible();
}

test("provider glyph appears for an agent shell and not for a plain shell", async () => {
	await startShellInSlot0();
	await expect(page.locator('[data-testid^="provider-logo-"]')).toHaveCount(0);
	await becomeClaudeAgent();
	await expect(page.getByTestId("provider-logo-claude")).toBeVisible();
});

test("close on a live shell confirms; cancel keeps it; confirm empties the slot", async () => {
	await page.getByTestId("slot-close-0").click();
	await expect(page.getByTestId("confirm-dialog")).toBeVisible();
	await page.getByTestId("confirm-dialog-cancel").click();
	await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
	await expect(page.getByTestId("slot-close-0")).toBeVisible();
	await page.getByTestId("slot-close-0").click();
	await page.getByTestId("confirm-dialog-confirm").click();
	await expect(page.getByTestId("slot-cta-0")).toBeVisible();
});

test("restart replaces the session, settles running, and still gates a live close", async () => {
	await startShellInSlot0();
	const before = await slotSessionId();
	expect(before).not.toBeNull();
	await page.getByTestId("slot-restart-0").click();
	await page.getByTestId("confirm-dialog-confirm").click();
	// (i) the terminal session id changes to the fresh replacement ...
	await expect.poll(async () => slotSessionId()).not.toBe(before);
	// (ii) ... and the slot stays populated — restart is never satisfiable by a
	// close.
	await expect(page.getByTestId("slot-restart-0")).toBeVisible();
	// (iii) the restarted shell settles back to "running". The OLD session's
	// delayed exit is dropped reducer-side (updateProcessStatus's
	// onlyIfTerminalSessionId pin) instead of misattributing "exited" to the
	// rebound process, so the badge reliably reaches running.
	await waitForSlotRunning();
	// (iv) the confirm gate is honored on the LIVE replacement: close now opens
	// the dialog (requestSlotAction only confirms a "running" process). Cancel to
	// leave the shell in place for the following tests.
	await page.getByTestId("slot-close-0").click();
	await expect(page.getByTestId("confirm-dialog")).toBeVisible();
	await page.getByTestId("confirm-dialog-cancel").click();
	await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
});

test("don't-ask-again silences close; the Settings toggle re-arms it", async () => {
	// The preceding restart test leaves slot 0 holding a live, running shell.
	// With the restart race fixed reducer-side (updateProcessStatus's
	// onlyIfTerminalSessionId pin), that inherited shell reliably reports
	// "running", so the first close below opens the gate — no fresh-shell
	// sidestep needed; just settle on running first.
	await waitForSlotRunning();
	await page.getByTestId("slot-close-0").click();
	await page.getByTestId("confirm-dialog-dontask").check();
	await page.getByTestId("confirm-dialog-confirm").click();
	await expect(page.getByTestId("slot-cta-0")).toBeVisible();
	await startShellInSlot0();
	await page.getByTestId("slot-close-0").click();
	// Silent: no dialog, slot empties directly.
	await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
	await expect(page.getByTestId("slot-cta-0")).toBeVisible();
	// Re-arm through the REAL Settings dialog toggle (spec §8) — sidebar gear
	// button carries aria-label="Settings" (SessionSidebar.tsx:844). exact: the
	// insights first-capture banner's "Manage in Settings" also substring-matches.
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	const settingsDialog = page.getByTestId("settings-dialog");
	await settingsDialog.getByLabel("confirm before closing a shell").check();
	await settingsDialog.getByRole("button", { name: "Close" }).click();
	await startShellInSlot0();
	await page.getByTestId("slot-close-0").click();
	await expect(page.getByTestId("confirm-dialog")).toBeVisible();
	await page.getByTestId("confirm-dialog-cancel").click();
});

test("don't-ask-again silences restart independently — close still asks", async () => {
	// Restart pref is still ask at this point; close was re-armed above.
	const before = await slotSessionId();
	await page.getByTestId("slot-restart-0").click();
	await expect(page.getByTestId("confirm-dialog")).toBeVisible();
	await page.getByTestId("confirm-dialog-dontask").check();
	await page.getByTestId("confirm-dialog-confirm").click();
	await expect.poll(async () => slotSessionId()).not.toBe(before);
	// Restart is now silent: no dialog, session replaced again directly.
	const mid = await slotSessionId();
	await page.getByTestId("slot-restart-0").click();
	await expect(page.getByTestId("confirm-dialog")).toHaveCount(0);
	await expect.poll(async () => slotSessionId()).not.toBe(mid);
	// Close's independent pref is untouched — it still asks. Verified DIRECTLY
	// against the shell just restarted twice above (no fresh-shell sidestep).
	//
	// This used to require a fresh shell to dodge a restart/exit-event race:
	// `onExit` (use-terminal-runtime.ts) resolves the exiting session's OWNER via
	// `findProcessByTerminalSessionId`, which reads `appWorkspacesRef` — a ref
	// that only catches up on the next render. `handleRestartProcess`
	// (use-process-actions.ts) kills the OLD terminal session and rebinds the
	// slot to a new one; when the OLD session's real "exit" event (from that
	// kill) was still in flight while the ref hadn't caught up to the rebind, it
	// was attributed to the already-rebound process, flipping its `status` from
	// "running" straight to "exited". `requestSlotAction` only confirms a
	// "running" process, so a close aimed at that mis-flagged process silently
	// bypassed the dialog. That is now fixed reducer-side: the exit action carries
	// `onlyIfTerminalSessionId`, and the reducer drops it when the process has
	// already been rebound to a new terminal session — so the restarted shell
	// reliably stays "running" and the gate is honored on it directly.
	await waitForSlotRunning();
	await page.getByTestId("slot-close-0").click();
	await expect(page.getByTestId("confirm-dialog")).toBeVisible();
	await page.getByTestId("confirm-dialog-cancel").click();
});

test("data-focus tracks real keyboard focus", async () => {
	const slot = page.getByTestId("slot-0");
	await page
		.locator("[data-terminal-session-id] .xterm-helper-textarea")
		.first()
		.focus();
	await expect(slot).toHaveAttribute("data-focus", "typing");
	// Cmd/Ctrl+F opens the find bar INSIDE the pane — still typing.
	await page.keyboard.press(
		process.platform === "darwin" ? "Meta+f" : "Control+f",
	);
	await expect(slot).toHaveAttribute("data-focus", "typing");
	await page.keyboard.press("Escape");
	// An OVERLAY INPUT steals focus (spec §8(e)): the file-jump overlay's
	// search input (FilesOverlay.tsx:184, .shell-files-overlay__search) takes
	// keyboard focus outside the pane. Opened via the EXISTING helper —
	// Meta+KeyP on macOS, Control+Shift+KeyP elsewhere (helpers/files-overlay.ts:8);
	// a bare Control+P would not open it off-mac.
	await page
		.locator("[data-terminal-session-id] .xterm-helper-textarea")
		.first()
		.focus();
	await expect(slot).toHaveAttribute("data-focus", "typing");
	await openFilesOverlayViaShortcut(page);
	await expect(page.locator(".shell-files-overlay__search")).toBeFocused();
	await expect(slot).toHaveAttribute("data-focus", "active");
	await closeFilesOverlay(page);
	// Header chrome outside the pane section also drops typing state.
	await page.getByTestId("slot-restart-0").focus();
	await expect(slot).toHaveAttribute("data-focus", "active");
});

test("selected pane is marked by its header band, not a coloured border", async () => {
	const slot = page.getByTestId("slot-0");
	const readIndicator = () =>
		page.evaluate(() => {
			const el = document.querySelector('[data-testid="slot-0"]')!;
			const header = el.querySelector(".shell-terminal-slot__header")!;
			const probe = document.createElement("div");
			probe.style.borderTop = "1px solid var(--panel-border)";
			el.appendChild(probe);
			const neutral = getComputedStyle(probe).borderTopColor;
			probe.remove();
			const band = getComputedStyle(header, "::before");
			return {
				border: getComputedStyle(el).borderLeftColor,
				neutral,
				animation: band.animationName,
				image: band.backgroundImage,
			};
		});

	await page
		.locator("[data-terminal-session-id] .xterm-helper-textarea")
		.first()
		.focus();
	await expect(slot).toHaveAttribute("data-focus", "typing");
	const typing = await readIndicator();
	expect(typing.border).toBe(typing.neutral);
	expect(typing.animation).toBe("terminal-slot-header-sweep");
	expect(typing.image).toContain("linear-gradient");

	await page.getByTestId("slot-restart-0").focus();
	await expect(slot).toHaveAttribute("data-focus", "active");
	const active = await readIndicator();
	expect(active.border).toBe(active.neutral);
	expect(active.animation).toBe("none");
	expect(active.image).toContain("linear-gradient");
});

test("TUI theme: 1px slot borders, 1px header-bottom, 2px stacked separator preserved", async () => {
	await page.evaluate(() =>
		(
			window as never as {
				ai14all: {
					settings: { write: (p: unknown) => Promise<unknown> };
				};
			}
		).ai14all.settings.write({ theme: "tui" }),
	);
	await expect(page.locator("html")).toHaveAttribute("data-theme", "tui");
	const widths = await page.evaluate(() => {
		const slot = document.querySelector('[data-testid="slot-0"]')!;
		const header = slot.querySelector(".shell-terminal-slot__header")!;
		// A workspace is registered in beforeAll, so a sidebar row always
		// exists — assert unconditionally (spec §8 (f)).
		const sidebarRow = document.querySelector(".shell-sidebar__row")!;
		return {
			slot: getComputedStyle(slot).borderTopWidth,
			headerBottom: getComputedStyle(header).borderBottomWidth,
			sidebar: getComputedStyle(sidebarRow).borderTopWidth,
		};
	});
	expect(widths.slot).toBe("1px");
	expect(widths.headerBottom).toBe("1px");
	expect(widths.sidebar).toBe("2px");
	// Stacked separator: switch to the stacked two-row layout ("2-h",
	// terminal-layouts.ts:40) via the layout dialog (TerminalActions button
	// aria-label="Choose layout"; tiles carry data-testid="layout-tile-<id>",
	// TerminalLayoutDialog.tsx:134), then fill slot 1 so a non-top-row HEADER
	// exists (empty slots render no header).
	await page.getByRole("button", { name: "Choose layout" }).click();
	await page.getByTestId("layout-tile-2-h").click();
	await page.getByTestId("slot-cta-1").click();
	await expect(page.getByTestId("slot-close-1")).toBeVisible();
	const stackedTop = await page.evaluate(() => {
		const slot = document.querySelector('[data-top-row="false"]')!;
		const header = slot.querySelector(".shell-terminal-slot__header")!;
		return getComputedStyle(header).borderTopWidth;
	});
	expect(stackedTop).toBe("2px");
});
