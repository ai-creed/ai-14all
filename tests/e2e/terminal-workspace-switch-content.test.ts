import {
	test,
	expect,
	_electron as electron,
	type ElectronApplication,
	type Page,
} from "@playwright/test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createTestRepo, type TestRepo } from "./fixtures/create-test-repo";
import { createSecondTestRepo } from "./fixtures/create-second-test-repo";

// Regression test for: "terminal renders empty after switching workspaces".
//
// Repro (observed): each workspace switch unmounts the leaving workspace's
// terminal panes (pane_unmounted in the shell-event log) and remounts a fresh
// xterm on return. Terminal output has no durable buffer, so the remounted
// pane has no content to replay and renders blank — the user sees the agent
// shell go empty. This asserts the user-visible symptom: text already shown in
// a terminal must survive a round-trip to another workspace and back.
//
// A single shell per workspace reproduces the root cause; the original report's
// two-agent setup is the same code path with more panes.

// Serial: the second test reuses the two workspaces loaded by the first.
test.describe.configure({ mode: "serial" });

let app: ElectronApplication | undefined;
let page: Page;
let repoA: TestRepo;
let repoB: TestRepo;
let persistedStateDir: string;
let persistedStatePath: string;
let userDataDir: string;

async function launchApp() {
	app = await electron.launch({
		args: ["out/main/index.js"],
		env: {
			...process.env,
			AI14ALL_E2E: "1",
			AI14ALL_E2E_PICK_PATH: repoA.repoPath,
			AI14ALL_WORKSPACE_STATE_PATH: persistedStatePath,
			AI14ALL_USER_DATA_PATH: userDataDir,
		},
	});
	page = await app.firstWindow({ timeout: 60_000 });
}

test.beforeAll(async () => {
	repoA = createTestRepo();
	repoB = createSecondTestRepo();
	persistedStateDir = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-wsswitch-")),
	);
	persistedStatePath = join(persistedStateDir, "workspace-state.json");
	userDataDir = realpathSync(mkdtempSync(join(tmpdir(), "ofa-user-data-")));
	await launchApp();
}, 60_000);

test.afterAll(async () => {
	try {
		if (app) await app.close();
	} finally {
		rmSync(persistedStateDir, { recursive: true, force: true });
		rmSync(userDataDir, { recursive: true, force: true });
		repoA?.cleanup();
		repoB?.cleanup();
	}
}, 90_000);

const workspaceSidebar = () =>
	page.getByRole("navigation", { name: "Worktree sessions" });

// Every hydrated workspace now keeps its terminal panel mounted; only the
// active workspace's panes are visible (aria-hidden="false"). Scope all
// terminal queries to the visible pane so we never accidentally read a hidden
// workspace's xterm.
const visiblePane = () =>
	page.locator('.shell-terminal-pane[aria-hidden="false"]').first();
const visibleAccessibilityTree = () =>
	visiblePane().locator(".xterm-accessibility-tree");

async function typeInActiveTerminal(line: string) {
	const ta = visiblePane().locator(".xterm-helper-textarea");
	await ta.waitFor({ state: "attached" });
	await ta.focus();
	await page.keyboard.type(line);
	await page.keyboard.press("Enter");
}

test("terminal output survives a workspace round-trip", async () => {
	test.setTimeout(120_000);

	// Load repo A and activate its main worktree (auto-creates a shell).
	await page.getByRole("button", { name: "Browse" }).click();
	await expect(page.locator("#repo-path")).toHaveValue(repoA.repoPath);
	await page.getByRole("button", { name: "Load" }).click();

	await expect(
		workspaceSidebar().getByRole("button", { name: / main$/i }),
	).toBeVisible({ timeout: 15_000 });
	await workspaceSidebar()
		.getByRole("button", { name: / main$/i })
		.click();

	await expect(
		page
			.locator(
				'[data-active="true"] .shell-terminal-slot:not(.shell-terminal-slot--empty)',
			)
			.first(),
	).toBeVisible({ timeout: 15_000 });
	await expect(page.locator("[data-terminal-session-id] .xterm")).toHaveCount(
		1,
		{ timeout: 10_000 },
	);

	await typeInActiveTerminal("echo MARKER_AAA");
	await expect(visibleAccessibilityTree()).toContainText("MARKER_AAA", {
		timeout: 10_000,
	});

	// Load repo B as a second workspace and activate it.
	await page.getByRole("button", { name: "Load workspace" }).click();
	await expect(
		page.getByRole("dialog", { name: "Load workspace" }),
	).toBeVisible({ timeout: 5_000 });
	await page.getByLabel("Repository path").fill(repoB.repoPath);
	await page.getByRole("button", { name: "Load" }).click();

	const nameA = basename(repoA.repoPath);
	const nameB = basename(repoB.repoPath);
	await expect(
		workspaceSidebar().getByRole("group", { name: nameB }),
	).toBeVisible({ timeout: 10_000 });
	await workspaceSidebar()
		.getByRole("group", { name: nameB })
		.getByRole("button", { name: / main$/i })
		.click();

	await expect(
		page
			.locator(
				'[data-active="true"] .shell-terminal-slot:not(.shell-terminal-slot--empty)',
			)
			.first(),
	).toBeVisible({ timeout: 15_000 });
	await typeInActiveTerminal("echo MARKER_BBB");
	await expect(visibleAccessibilityTree()).toContainText("MARKER_BBB", {
		timeout: 10_000,
	});

	// Round-trip: switch to A, then back to B.
	await workspaceSidebar()
		.getByRole("group", { name: nameA })
		.getByRole("button", { name: / main$/i })
		.click();
	await expect(
		workspaceSidebar().getByRole("group", { name: nameA }),
	).toHaveAttribute("data-active-workspace", "true", { timeout: 10_000 });

	await workspaceSidebar()
		.getByRole("group", { name: nameB })
		.getByRole("button", { name: / main$/i })
		.click();
	await expect(
		workspaceSidebar().getByRole("group", { name: nameB }),
	).toHaveAttribute("data-active-workspace", "true", { timeout: 10_000 });

	await expect(
		page
			.locator(
				'[data-active="true"] .shell-terminal-slot:not(.shell-terminal-slot--empty)',
			)
			.first(),
	).toBeVisible({ timeout: 10_000 });

	// The terminal that previously showed MARKER_BBB must still show it after
	// the round-trip. Today it renders blank (pane unmounted + no replay).
	await expect(visibleAccessibilityTree()).toContainText("MARKER_BBB", {
		timeout: 10_000,
	});
});

// Covers the second half of the root-cause contract from the diagnosis:
// output produced WHILE a workspace is inactive must still be written into its
// (hidden) xterm, so it appears on return. Before the fix, switching away
// unmounted the pane and tore down its PTY output subscription, so anything the
// PTY emitted while hidden was delivered to no subscriber and lost forever —
// this asserts it is captured instead. Relies on the two workspaces loaded by
// the previous (serial) test, with B currently active.
test("output emitted while a workspace is inactive appears after switching back", async () => {
	test.setTimeout(120_000);

	const nameA = basename(repoA.repoPath);
	const nameB = basename(repoB.repoPath);

	// B is active from the previous test. Start a command in B that emits its
	// marker only after a delay, so the output lands after we have switched away.
	await expect(
		workspaceSidebar().getByRole("group", { name: nameB }),
	).toHaveAttribute("data-active-workspace", "true", { timeout: 10_000 });
	await typeInActiveTerminal("sleep 2 && echo HIDDEN_WHILE_INACTIVE");

	// Switch to A immediately — well before the 2s sleep elapses — so the echo
	// fires while B's pane is hidden/inactive.
	await workspaceSidebar()
		.getByRole("group", { name: nameA })
		.getByRole("button", { name: / main$/i })
		.click();
	await expect(
		workspaceSidebar().getByRole("group", { name: nameA }),
	).toHaveAttribute("data-active-workspace", "true", { timeout: 10_000 });

	// The visible (A) terminal must not be the one emitting the marker, and the
	// marker has not fired yet anyway — guards against the output happening while
	// B was still visible.
	await expect(visibleAccessibilityTree()).not.toContainText(
		"HIDDEN_WHILE_INACTIVE",
	);

	// Wait on A long enough for B's delayed echo to fire while B is hidden.
	await page.waitForTimeout(3_000);

	// Back to B: the output produced while it was inactive must now be present.
	await workspaceSidebar()
		.getByRole("group", { name: nameB })
		.getByRole("button", { name: / main$/i })
		.click();
	await expect(
		workspaceSidebar().getByRole("group", { name: nameB }),
	).toHaveAttribute("data-active-workspace", "true", { timeout: 10_000 });

	await expect(visibleAccessibilityTree()).toContainText(
		"HIDDEN_WHILE_INACTIVE",
		{ timeout: 10_000 },
	);
});

// Regression test for: "terminal renders empty after switching IN-WORKSPACE
// sessions" (docs/bugreports/bug-terminal-empty-on-workspace-switch.md).
//
// Distinct from the cross-workspace case above. Switching the SELECTED WORKTREE
// within a single workspace changes the panel's active session, so the panel
// renders a different set of slots — the leaving session's panes are removed
// from the tree and the returning session's panes are mounted fresh. A
// cross-workspace switch (the negative control in the report) only toggles
// panel visibility and keeps every pane mounted, which is why text survives
// there but is lost here.
//
// Reuses repo A (loaded by the first test); the test repo ships two worktrees,
// main and feature-a, i.e. two in-workspace sessions. B is active coming in.
test("terminal output survives an in-workspace session round-trip", async () => {
	test.setTimeout(120_000);

	const nameA = basename(repoA.repoPath);
	const groupA = () => workspaceSidebar().getByRole("group", { name: nameA });
	const mainBtn = () => groupA().getByRole("button", { name: / main$/i });
	const featureBtn = () => groupA().getByRole("button", { name: /feature-a/i });
	const activeNonEmptySlot = () =>
		page
			.locator(
				'[data-active="true"] .shell-terminal-slot:not(.shell-terminal-slot--empty)',
			)
			.first();

	// Activate A's main worktree session and print a marker into its shell.
	await mainBtn().click();
	await expect(mainBtn()).toHaveAttribute("data-selected", "true", {
		timeout: 10_000,
	});
	await expect(activeNonEmptySlot()).toBeVisible({ timeout: 15_000 });
	await typeInActiveTerminal("echo MARKER_INWS");
	await expect(visibleAccessibilityTree()).toContainText("MARKER_INWS", {
		timeout: 10_000,
	});

	// Switch to the sibling feature-a session in the SAME workspace.
	await featureBtn().click();
	await expect(featureBtn()).toHaveAttribute("data-selected", "true", {
		timeout: 10_000,
	});
	await expect(activeNonEmptySlot()).toBeVisible({ timeout: 15_000 });

	// Switch back to the main session.
	await mainBtn().click();
	await expect(mainBtn()).toHaveAttribute("data-selected", "true", {
		timeout: 10_000,
	});
	await expect(activeNonEmptySlot()).toBeVisible({ timeout: 10_000 });

	// The main session's terminal must still show the marker it printed before
	// the round-trip. Today it renders blank: switching away removed the pane
	// and switching back mounted a fresh, empty xterm, and terminal output has
	// no durable buffer to replay.
	await expect(visibleAccessibilityTree()).toContainText("MARKER_INWS", {
		timeout: 10_000,
	});
});

// ---------------------------------------------------------------------------
// Terminal remount fidelity (spec 2026-12-01-terminal-remount-fidelity §6
// task 6). The renderer terminal registry keeps one xterm per session alive
// across pane remounts; these cases prove it in the real app layout. They run
// in repo A, on the main session left selected by the previous test, and
// switch to the sibling feature-a session and back to remount main's panes.
// ---------------------------------------------------------------------------

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const INLINE_FLOOD = join(FIXTURES, "inline-flood.mjs");
const MOUSE_ECHO_TUI = join(FIXTURES, "mouse-echo-tui.mjs");
// The node running Playwright, so the fixtures never depend on the shell PATH.
const NODE = process.execPath;
// The addon-reserved scrollbar width: FitAddon 0.11 subtracts
// `overviewRuler?.width || 14` whenever scrollback !== 0.
const FIT_ADDON_SCROLLBAR_PX = 14;
const SCROLLBACK_ROWS = 10_000;

type DebugEntry = {
	sessionId: string;
	createdBy: "write" | "attach";
	writtenChars: number;
	parked: boolean;
	attachedEver: boolean;
	measuredEver: boolean;
	attached: boolean;
};
type DebugWindow = Window & {
	__ai14allTerminalRegistry: {
		entries(): DebugEntry[];
		holdAttach(on: boolean): void;
	};
	ai14all: {
		terminals: { sendInput(id: string, data: string): Promise<void> };
	};
};

const groupA = () =>
	workspaceSidebar().getByRole("group", { name: basename(repoA.repoPath) });
const mainBtnA = () => groupA().getByRole("button", { name: / main$/i });
const featureBtnA = () => groupA().getByRole("button", { name: /feature-a/i });
// Each hydrated workspace keeps its panel mounted, so slot test ids repeat;
// scope them to the active panel.
const activeSlot = (index: number) =>
	page.locator(`[data-active="true"] [data-testid="slot-${index}"]`);
const paneFor = (sessionId: string) =>
	page.locator(`.shell-terminal-pane[data-terminal-session-id="${sessionId}"]`);

const registryEntries = () =>
	page.evaluate(() =>
		(window as unknown as DebugWindow).__ai14allTerminalRegistry.entries(),
	);
async function registryEntry(sessionId: string): Promise<DebugEntry | null> {
	return (
		(await registryEntries()).find((e) => e.sessionId === sessionId) ?? null
	);
}
const holdAttach = (on: boolean) =>
	page.evaluate(
		(value) =>
			(window as unknown as DebugWindow).__ai14allTerminalRegistry.holdAttach(
				value,
			),
		on,
	);

/** Sends input over the backend bridge (no xterm keystroke, so no scroll-to-bottom). */
const sendInput = (sessionId: string, data: string) =>
	page.evaluate(
		({ id, d }) =>
			(window as unknown as DebugWindow).ai14all.terminals.sendInput(id, d),
		{ id: sessionId, d: data },
	);

async function selectSession(btn: () => ReturnType<typeof mainBtnA>) {
	await btn().click();
	await expect(btn()).toHaveAttribute("data-selected", "true", {
		timeout: 10_000,
	});
}

/** In-workspace session switch away (to feature-a) and back to main. */
async function sessionRoundTrip(whileAway?: () => Promise<void>) {
	await selectSession(featureBtnA);
	await whileAway?.();
	await selectSession(mainBtnA);
}

async function typeInPane(sessionId: string, line: string) {
	const ta = paneFor(sessionId).locator(".xterm-helper-textarea");
	await ta.waitFor({ state: "attached" });
	await ta.focus();
	await page.keyboard.type(line);
	await page.keyboard.press("Enter");
}

/** The pane's rendered rows (DOM renderer), one string per viewport row. */
const paneRows = (sessionId: string) =>
	paneFor(sessionId)
		.locator(".xterm-rows")
		.evaluate((rows) =>
			Array.from(rows.children, (row) =>
				(row.textContent ?? "").replace(/\u00a0/g, " ").trimEnd(),
			),
		);

const topLine = async (sessionId: string) => (await paneRows(sessionId))[0];

/** LINE-nnnnn number at the start of a row, or null. */
const lineNumber = (row: string | undefined) => {
	const m = /^LINE-(\d{5}) /.exec(row ?? "");
	return m ? Number(m[1]) : null;
};

type ViewportDom = { scrollTop: number; rowHeight: number };
const viewportDom = (sessionId: string): Promise<ViewportDom> =>
	paneFor(sessionId)
		.locator(".xterm")
		.evaluate((xterm) => {
			const viewport = xterm.querySelector(".xterm-viewport") as HTMLElement;
			const firstRow = xterm.querySelector(".xterm-rows > div") as HTMLElement;
			return {
				scrollTop: viewport.scrollTop,
				// DomRenderer sizes each row to css.cell.height, the row height the
				// viewport scrolls by.
				rowHeight: Number.parseFloat(firstRow.style.height),
			};
		});

async function wheelOverPane(sessionId: string, deltaY: number) {
	const box = await paneFor(sessionId).boundingBox();
	expect(box).not.toBeNull();
	await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
	await page.mouse.wheel(0, deltaY);
}

async function setWindowSize(width: number, height: number) {
	await app!.evaluate(
		({ BrowserWindow }, size) => {
			BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height);
		},
		{ width, height },
	);
}
const windowSize = () =>
	app!.evaluate(({ BrowserWindow }) => {
		const [width, height] = BrowserWindow.getAllWindows()[0]!.getSize();
		return { width: width!, height: height! };
	});

type Oracle = {
	fontFamily: string;
	fontSize: number;
	fontLoaded: boolean;
	dpr: number;
	cellW: number;
	cellH: number;
	availW: number;
	availH: number;
	fracW: number;
	fracH: number;
	expCols: number;
	expRows: number;
};

/**
 * Independent expectation for the pane's fitted geometry, replicating
 * FitAddon 0.11 `proposeDimensions` with inputs measured outside xterm: the
 * terminal's effective font from its own `.xterm-rows`, a probe span shaped
 * like xterm's DomMeasureStrategy, and the `.xterm` parent's computed box.
 *
 * `held: true` is only for settling the rounding guard while the attach is
 * held: the element is parked and cannot be mapped to its session in the DOM,
 * so it reads the shared terminal font family from the parking host and the
 * size from the pane's live `data-terminal-font-size`, with the pane's
 * container as the box. The asserted oracle is always the attached one.
 */
const computeOracle = (
	sessionId: string,
	opts: { held?: boolean } = {},
): Promise<Oracle> =>
	page.evaluate(
		async ({ id, scrollbar, held }) => {
			await document.fonts.ready;
			const pane = document.querySelector(
				`.shell-terminal-pane[data-terminal-session-id="${id}"]`,
			) as HTMLElement;
			const container = pane.querySelector(
				".shell-terminal-pane__viewport",
			) as HTMLElement;
			const xterm = (
				held
					? document.querySelector("[data-terminal-parking-host] .xterm")
					: container.querySelector(":scope > .xterm")
			) as HTMLElement;
			const rowsStyle = getComputedStyle(
				xterm.querySelector(".xterm-rows") as HTMLElement,
			);
			const fontFamily = rowsStyle.fontFamily;
			const fontSize = held
				? Number(pane.getAttribute("data-terminal-font-size"))
				: Number.parseFloat(rowsStyle.fontSize);
			const fontLoaded = document.fonts.check(
				`${fontSize}px "AI14All Terminal Powerline"`,
			);
			const probe = document.createElement("span");
			Object.assign(probe.style, {
				fontFamily,
				fontSize: `${fontSize}px`,
				whiteSpace: "pre",
				fontKerning: "none",
				lineHeight: "normal",
				position: "absolute",
				visibility: "hidden",
			});
			probe.textContent = "W".repeat(32);
			document.body.appendChild(probe);
			const dpr = window.devicePixelRatio;
			const cellW = probe.offsetWidth / 32;
			// lineHeight 1 and DomRenderer._updateDimensions rounding.
			const cellH = Math.floor(Math.ceil(probe.offsetHeight * dpr) * 1) / dpr;
			probe.remove();
			const box = getComputedStyle(held ? container : xterm.parentElement!);
			const pad = getComputedStyle(xterm);
			const px = (v: string) => Number.parseInt(v, 10);
			const availW =
				Math.max(0, px(box.width)) -
				(px(pad.paddingLeft) + px(pad.paddingRight)) -
				scrollbar;
			const availH =
				px(box.height) - (px(pad.paddingTop) + px(pad.paddingBottom));
			const frac = (v: number) => v - Math.floor(v);
			return {
				fontFamily,
				fontSize,
				fontLoaded,
				dpr,
				cellW,
				cellH,
				availW,
				availH,
				fracW: frac(availW / cellW),
				fracH: frac(availH / cellH),
				expCols: Math.max(2, Math.floor(availW / cellW)),
				expRows: Math.max(1, Math.floor(availH / cellH)),
			};
		},
		{ id: sessionId, scrollbar: FIT_ADDON_SCROLLBAR_PX, held: !!opts.held },
	);

const guardOk = (o: Oracle) =>
	o.fracW >= 0.05 && o.fracW <= 0.95 && o.fracH >= 0.05 && o.fracH <= 0.95;

/**
 * Rounding guard: while the attach is held (nothing measured yet), nudge the
 * window — and so the slot — until neither floor sits near a boundary, so
 * canvas rounding cannot flip it. Returns the settled oracle.
 */
async function settleSlotForOracle(sessionId: string): Promise<Oracle> {
	const base = await windowSize();
	for (let step = 0; step < 16; step++) {
		if (step > 0) {
			await setWindowSize(base.width + step * 3, base.height + step * 5);
			await page.waitForTimeout(150);
		}
		const oracle = await computeOracle(sessionId, { held: true });
		if (guardOk(oracle)) return oracle;
	}
	throw new Error("no slot size satisfied the oracle rounding guard");
}

function assertOracleSane(o: Oracle) {
	expect(o.fontLoaded, `font loaded: ${JSON.stringify(o)}`).toBe(true);
	expect(guardOk(o), `rounding guard: ${JSON.stringify(o)}`).toBe(true);
	// 80×24 is the spawn geometry; it must not pass by coincidence.
	expect(
		Math.abs(o.expCols - 80) >= 5 || Math.abs(o.expRows - 24) >= 3,
		`far from 80x24: ${JSON.stringify(o)}`,
	).toBe(true);
}

/** Asserts xterm's geometry and the program's `stty size` equal the oracle exactly. */
async function expectFittedGeometry(sessionId: string, oracle: Oracle) {
	const pane = paneFor(sessionId);
	await expect(pane).toHaveAttribute(
		"data-terminal-cols",
		String(oracle.expCols),
		{ timeout: 10_000 },
	);
	await expect(pane).toHaveAttribute(
		"data-terminal-rows",
		String(oracle.expRows),
		{ timeout: 10_000 },
	);
	const sttyLine = `${oracle.expRows} ${oracle.expCols}`;
	await typeInPane(sessionId, "stty size");
	await expect
		.poll(async () => (await paneRows(sessionId)).some((r) => r === sttyLine), {
			message: `stty size should print exactly "${sttyLine}"`,
			timeout: 10_000,
		})
		.toBe(true);
	const entry = await registryEntry(sessionId);
	expect(entry?.measuredEver).toBe(true);
	expect(entry?.parked).toBe(false);
}

const state: { s1: string; s2: string } = { s1: "", s2: "" };

test("R2-3 first attach of an entry created by output before any pane attached", async () => {
	test.setTimeout(120_000);
	await selectSession(mainBtnA);
	const slot0Pane = activeSlot(0).locator("[data-terminal-session-id]");
	await expect(slot0Pane).toBeVisible({ timeout: 15_000 });
	state.s1 = (await slot0Pane.getAttribute("data-terminal-session-id"))!;

	// 1. Precondition setup: hold every attach, then launch a second shell.
	const before = new Set((await registryEntries()).map((e) => e.sessionId));
	await holdAttach(true);
	try {
		await page.getByTestId("terminal-add-shell").click();
		await expect(activeSlot(1)).toBeVisible({ timeout: 15_000 });
		const slot1Pane = activeSlot(1).locator("[data-terminal-session-id]");
		await expect(slot1Pane).toHaveCount(1, { timeout: 15_000 });
		state.s2 = (await slot1Pane.getAttribute("data-terminal-session-id"))!;
		expect(before.has(state.s2)).toBe(false);

		// 2. Witness the precondition: real PTY output written while parked and
		// never measured or attached.
		await expect
			.poll(async () => registryEntry(state.s2), { timeout: 15_000 })
			.toMatchObject({
				writtenChars: expect.any(Number),
				parked: true,
				attachedEver: false,
				measuredEver: false,
			});
		await expect
			.poll(async () => (await registryEntry(state.s2))?.writtenChars ?? 0, {
				timeout: 15_000,
			})
			.toBeGreaterThan(0);
		const witness = (await registryEntry(state.s2))!;
		expect(witness).toMatchObject({
			parked: true,
			attachedEver: false,
			measuredEver: false,
		});
		test.info().annotations.push({
			type: "precondition",
			description: JSON.stringify(witness),
		});

		// Rounding guard while still held (the only slot resizing allowed).
		const held = await settleSlotForOracle(state.s2);
		await page.waitForTimeout(300);
		expect(await registryEntry(state.s2)).toMatchObject({
			parked: true,
			attachedEver: false,
			measuredEver: false,
		});
		test.info().annotations.push({
			type: "oracle-held",
			description: JSON.stringify(held),
		});
	} finally {
		// 3. Release. No window resize or font change from here on.
		await holdAttach(false);
	}

	// 4. Independent expectation, measured with the terminal attached.
	const oracle = await computeOracle(state.s2);
	test.info().annotations.push({
		type: "oracle",
		description: JSON.stringify(oracle),
	});
	assertOracleSane(oracle);

	// 5–6. Exact: xterm cols/rows and the program's stty size.
	await expectFittedGeometry(state.s2, oracle);
});

test("R2-3 remount into a differently sized slot refits to the new slot", async () => {
	test.setTimeout(120_000);
	const previous = await computeOracle(state.s2);
	const size = await windowSize();

	await selectSession(featureBtnA);
	// While main's panes are unmounted, shrink the window so main's slots come
	// back at a different size, and hold attach so the guard can be settled
	// before anything measures.
	try {
		await setWindowSize(size.width - 180, size.height - 140);
		await holdAttach(true);
		try {
			await selectSession(mainBtnA);
			await expect(paneFor(state.s2)).toHaveCount(1, { timeout: 15_000 });
			await settleSlotForOracle(state.s2);
		} finally {
			await holdAttach(false);
		}

		const oracle = await computeOracle(state.s2);
		test.info().annotations.push({
			type: "oracle-remount",
			description: JSON.stringify(oracle),
		});
		assertOracleSane(oracle);
		expect(
			oracle.expCols !== previous.expCols ||
				oracle.expRows !== previous.expRows,
			"the remount slot must differ in geometry",
		).toBe(true);
		await expectFittedGeometry(state.s2, oracle);
	} finally {
		await setWindowSize(size.width, size.height);
	}
});

test("viewport DOM sync after switch", async () => {
	test.setTimeout(120_000);
	const s1 = state.s1;
	await typeInPane(s1, `"${NODE}" "${INLINE_FLOOD}"`);
	await expect
		.poll(
			async () => (await paneRows(s1)).some((r) => r.startsWith("LINE-06599 ")),
			{
				timeout: 20_000,
			},
		)
		.toBe(true);

	const { rowHeight } = await viewportDom(s1);
	const bottomTop = lineNumber(await topLine(s1));
	await wheelOverPane(s1, -20 * rowHeight);
	await expect
		.poll(async () => lineNumber(await topLine(s1)), { timeout: 5_000 })
		.toBe(bottomTop! - 20);

	const recorded = await topLine(s1);
	const before = await viewportDom(s1);
	// A live pane after a wheel scroll: the DOM drove the buffer, so this is ydisp.
	const viewportY = Math.round(before.scrollTop / before.rowHeight);

	await sessionRoundTrip();
	await expect(paneFor(s1)).toBeVisible({ timeout: 10_000 });

	// The same line is on top, and the DOM follows the buffer.
	await expect.poll(() => topLine(s1), { timeout: 10_000 }).toBe(recorded);
	await expect
		.poll(
			async () => {
				const after = await viewportDom(s1);
				return Math.abs(after.scrollTop - viewportY * after.rowHeight) <= 1;
			},
			{ timeout: 10_000 },
		)
		.toBe(true);

	// One row-height wheel tick (scrollSensitivity 1) moves one line from the
	// restored position — not from the top.
	const recordedN = lineNumber(recorded)!;
	await wheelOverPane(s1, rowHeight);
	await expect
		.poll(async () => lineNumber(await topLine(s1)), { timeout: 5_000 })
		.toBe(recordedN + 1);
	expect(await topLine(s1)).not.toMatch(/^LINE-00000 /);
});

test("scrolled-up viewport survives a remount into a differently sized slot", async () => {
	test.setTimeout(120_000);
	const s1 = state.s1;
	const paneGeometry = async () => ({
		cols: await paneFor(s1).getAttribute("data-terminal-cols"),
		rows: await paneFor(s1).getAttribute("data-terminal-rows"),
	});
	// The flood from the previous test is still on screen, scrolled up.
	const { rowHeight } = await viewportDom(s1);
	await wheelOverPane(s1, -15 * rowHeight);
	await page.waitForTimeout(300);
	const recorded = await topLine(s1);
	const bottomTop =
		6_599 - Number(await paneFor(s1).getAttribute("data-terminal-rows")) + 2;
	expect(lineNumber(recorded)).toBeLessThan(bottomTop);
	const size = await windowSize();
	const smaller = { width: size.width - 120, height: size.height - 90 };
	const original = await paneGeometry();

	// Restore the window even on failure so later serial tests see full size.
	try {
		// Reference: the same resize applied to the mounted, visible pane. Reflow of
		// the wrapped lines above can move the top line; whatever it does is the
		// expectation for the remount.
		await setWindowSize(smaller.width, smaller.height);
		await expect.poll(paneGeometry, { timeout: 10_000 }).not.toEqual(original);
		await page.waitForTimeout(300);
		const reference = await topLine(s1);
		await setWindowSize(size.width, size.height);
		await expect.poll(paneGeometry, { timeout: 10_000 }).toEqual(original);
		await expect.poll(() => topLine(s1), { timeout: 5_000 }).toBe(recorded);

		// Remount: change the slot size while main's panes are unmounted.
		await sessionRoundTrip(() => setWindowSize(smaller.width, smaller.height));
		await expect(paneFor(s1)).toBeVisible({ timeout: 10_000 });
		await expect.poll(paneGeometry, { timeout: 10_000 }).not.toEqual(original);
		await page.waitForTimeout(300);

		// Same top line as the mounted reference, i.e. not jumped to the bottom.
		expect(await topLine(s1)).toBe(reference);
		const referenceN = lineNumber(reference)!;
		expect(referenceN).toBeLessThan(bottomTop - 5);
		// The wheel still moves one line from there.
		await wheelOverPane(s1, rowHeight);
		await expect
			.poll(async () => lineNumber(await topLine(s1)), { timeout: 5_000 })
			.toBe(referenceN + 1);
	} finally {
		await setWindowSize(size.width, size.height);
	}
});

test("inline output over 256 KiB keeps its earliest lines after a round-trip", async () => {
	test.setTimeout(120_000);
	const s1 = state.s1;
	await sessionRoundTrip();
	await expect(paneFor(s1)).toBeVisible({ timeout: 10_000 });

	const { rowHeight } = await viewportDom(s1);
	// Scroll to the very top of the scrollback.
	for (let i = 0; i < 8; i++) await wheelOverPane(s1, -1_000 * rowHeight);
	await expect
		.poll(async () => (await viewportDom(s1)).scrollTop, { timeout: 5_000 })
		.toBe(0);
	await expect
		.poll(
			async () => (await paneRows(s1)).some((r) => r.startsWith("LINE-00000 ")),
			{
				timeout: 10_000,
			},
		)
		.toBe(true);
});

test("output while away past retention keeps the reference viewport rule", async () => {
	test.setTimeout(150_000);
	const s1 = state.s1;
	// Stop the waiting flood (typing also returns the view to the bottom) and
	// flood again so there is history to scroll up into.
	const ta = paneFor(s1).locator(".xterm-helper-textarea");
	await ta.focus();
	await page.keyboard.press("Control+c");
	await typeInPane(s1, `"${NODE}" "${INLINE_FLOOD}" --start 20000`);
	await expect
		.poll(
			async () => (await paneRows(s1)).some((r) => r.startsWith("LINE-26599 ")),
			{
				timeout: 20_000,
			},
		)
		.toBe(true);

	const { rowHeight } = await viewportDom(s1);
	const bottomTop = lineNumber(await topLine(s1));
	await wheelOverPane(s1, -20 * rowHeight);
	await expect
		.poll(async () => lineNumber(await topLine(s1)), { timeout: 5_000 })
		.toBe(bottomTop! - 20);
	const recordedN = lineNumber(await topLine(s1))!;

	const PAST_START = 50_000;
	const PAST_COUNT = 13_000;
	await sessionRoundTrip(async () => {
		// While away: print past the scrollback retention into the parked terminal.
		const written = (await registryEntry(s1))!.writtenChars;
		await sendInput(s1, "\x03");
		await sendInput(
			s1,
			`"${NODE}" "${INLINE_FLOOD}" --past-retention --start ${PAST_START}\r`,
		);
		// 13 000 rows × 41 bytes, plus onlcr's \r per line.
		await expect
			.poll(async () => (await registryEntry(s1))!.writtenChars - written, {
				timeout: 30_000,
			})
			.toBeGreaterThanOrEqual(PAST_COUNT * 42);
		expect((await registryEntry(s1))!.parked).toBe(true);
	});
	await expect(paneFor(s1)).toBeVisible({ timeout: 10_000 });

	// Reference rule (§3.4): output while scrolled up keeps ydisp; trimming
	// decrements it, clamped at 0. The buffer now holds scrollback + rows rows:
	// the last is the cursor row, the one before it the final flood line. The
	// recorded line (from the earlier flood) was trimmed, so the expected top
	// line is the first retained one.
	// data-terminal-rows appears only once the remounted pane has measured.
	await expect(paneFor(s1)).toHaveAttribute("data-terminal-rows", /^\d+$/, {
		timeout: 10_000,
	});
	const rows = Number(await paneFor(s1).getAttribute("data-terminal-rows"));
	const lastLine = PAST_START + PAST_COUNT - 1;
	const firstRetained = lastLine - (SCROLLBACK_ROWS + rows - 2);
	expect(recordedN, "recorded line must have been trimmed").toBeLessThan(
		PAST_START,
	);
	await expect
		.poll(async () => lineNumber(await topLine(s1)), { timeout: 10_000 })
		.toBe(firstRetained);
	// viewportY is 0: the DOM scrollTop must be 0 × rowHeight.
	await expect
		.poll(async () => (await viewportDom(s1)).scrollTop, { timeout: 10_000 })
		.toBeLessThanOrEqual(1);
	// Already at the top: a wheel up does not move it.
	await wheelOverPane(s1, -rowHeight);
	await page.waitForTimeout(300);
	expect(lineNumber(await topLine(s1))).toBe(firstRetained);
	// One tick down moves one line from there.
	await wheelOverPane(s1, rowHeight);
	await expect
		.poll(async () => lineNumber(await topLine(s1)), { timeout: 5_000 })
		.toBe(firstRetained + 1);

	// Leave the shell at a prompt for later tests.
	await ta.focus();
	await page.keyboard.press("Control+c");
});

test("Codex-like alt-screen TUI still receives the wheel after a session round-trip", async () => {
	test.setTimeout(120_000);
	const s2 = state.s2;
	await typeInPane(s2, `"${NODE}" "${MOUSE_ECHO_TUI}"`);
	await expect
		.poll(async () => (await paneRows(s2)).includes("MOUSE-ECHO-READY"), {
			timeout: 20_000,
		})
		.toBe(true);

	await sessionRoundTrip();
	await expect(paneFor(s2)).toBeVisible({ timeout: 10_000 });
	await expect
		.poll(async () => (await paneRows(s2)).includes("MOUSE-ECHO-READY"), {
			timeout: 10_000,
		})
		.toBe(true);

	await wheelOverPane(s2, -120);
	await wheelOverPane(s2, 120);
	await expect
		.poll(
			async () => (await paneRows(s2)).some((r) => /^MOUSE:<6[45];/.test(r)),
			{ timeout: 10_000 },
		)
		.toBe(true);

	// Exit the TUI back to the shell prompt.
	await paneFor(s2).locator(".xterm-helper-textarea").focus();
	await page.keyboard.press("Control+c");
	await expect
		.poll(async () => (await paneRows(s2)).includes("MOUSE-ECHO-READY"), {
			timeout: 10_000,
		})
		.toBe(false);
});

test("exited slotted shell keeps its final output across a session switch", async () => {
	test.setTimeout(120_000);
	const s2 = state.s2;
	// printf, so the marker appears only in the output, never in the typed input.
	await typeInPane(s2, "printf 'FINAL-%s\\n' MARK; exit");
	await expect(paneFor(s2).locator(".xterm-accessibility-tree")).toContainText(
		"FINAL-MARK",
		{ timeout: 10_000 },
	);
	await expect(
		page.locator('[data-active="true"] [data-testid="slot-badge-1"]'),
	).toHaveAttribute("data-status", /exited|error/, { timeout: 15_000 });

	await sessionRoundTrip();

	await expect(paneFor(s2)).toBeVisible({ timeout: 10_000 });
	await expect(paneFor(s2).locator(".xterm-accessibility-tree")).toContainText(
		"FINAL-MARK",
		{ timeout: 10_000 },
	);
});
