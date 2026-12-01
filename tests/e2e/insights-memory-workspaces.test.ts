/**
 * Memory attribution across workspaces (Task 51, plan decision 5): with a
 * terminal in each of two workspaces and the second one active, the renderer
 * report attributes BOTH terminals (the registry holds output for every
 * hydrated workspace), so no false `orphan-terminal` or `count-mismatch`
 * finding opens. Closing the inactive-turned-active workspace's terminal
 * through the slot chrome releases it on both sides instead of leaking an
 * orphan.
 *
 * Harness copied from tests/e2e/insights-memory.test.ts; the second-workspace
 * flow from tests/e2e/terminal-workspace-switch-content.test.ts. The renderer
 * reports on enable and then every 30 s (no seam forces one), so the test
 * waits for a real report taken after both terminals exist, and for one taken
 * after the close.
 */
import {
	test,
	expect,
	_electron as electron,
	type ElectronApplication,
	type Page,
} from "@playwright/test";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createTestRepo, type TestRepo } from "./fixtures/create-test-repo";
import { createSecondTestRepo } from "./fixtures/create-second-test-repo";
import { closeApp } from "./fixtures/close-app";

const HERE = dirname(fileURLToPath(import.meta.url)); // ESM-safe; no __dirname

/** Covers one missed 30 s renderer report cadence under load. */
const RENDERER_REPORT_WAIT_MS = 75_000;

const enabledSettings = JSON.stringify({
	version: 1,
	usageTelemetry: {
		enabled: true,
		includeUntracked: false,
		chipRange: "week",
		insights: { enabled: true, noticeShown: true },
	},
});

let app: ElectronApplication;
let page: Page;
let repoA: TestRepo;
let repoB: TestRepo;
let userDataDir: string;
let whisperRoot: string;
let tempHome: string;

type TerminalRow = {
	sessionId: string;
	side: "main" | "renderer";
	workspaceId: string | null;
	state: "live" | "exited" | "orphan";
};

type Snapshot = {
	points: number;
	terminals: TerminalRow[];
	findings: { rule: string; state: string; subject: string | null }[];
};

/** One main sample, then the newest run's points, terminal rows and findings. */
async function sampleAndRead(page: Page): Promise<Snapshot> {
	return page.evaluate(async () => {
		await window.ai14all.__insightsTest!.memorySample();
		const memory = window.ai14all.insights.memory;
		const runs = await memory.runs();
		if (!runs.ok || runs.data.length === 0)
			return { points: 0, terminals: [], findings: [] };
		const runId = runs.data[0].appRunId;
		const series = await memory.series(runId, "run");
		const findings = await memory.findings(runId);
		return {
			points: series.ok ? series.data.points.length : 0,
			terminals: series.ok
				? series.data.terminals.map((t) => ({
						sessionId: t.sessionId,
						side: t.side,
						workspaceId: t.workspaceId,
						state: t.state,
					}))
				: [],
			findings: findings.ok
				? findings.data.map((f) => ({
						rule: f.rule,
						state: f.state,
						subject: f.subject,
					}))
				: [],
		};
	});
}

/** Take `n` more stored samples (each poll round adds at most one). */
async function takeMoreSamples(page: Page, n: number): Promise<Snapshot> {
	const start = (await sampleAndRead(page)).points;
	let last: Snapshot | null = null;
	await expect
		.poll(
			async () => {
				last = await sampleAndRead(page);
				return last.points;
			},
			{ timeout: 20_000, intervals: [500] },
		)
		.toBeGreaterThanOrEqual(start + n);
	return last!;
}

type WarningLine = { event: string; rule: string; findingId: string };

function readWarningLines(): WarningLine[] {
	const file = join(userDataDir, "logs", "memory-warnings.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.flatMap((l) => {
			// A line can be mid-append when the read happens; skip it.
			try {
				return [JSON.parse(l) as WarningLine];
			} catch {
				return [];
			}
		});
}

const attributionRules = new Set(["orphan-terminal", "count-mismatch"]);

function expectNoAttributionFindings(snap: Snapshot): void {
	expect(snap.findings.filter((f) => attributionRules.has(f.rule))).toEqual([]);
	expect(
		readWarningLines().filter((l) => attributionRules.has(l.rule)),
	).toEqual([]);
}

const workspaceSidebar = () =>
	page.getByRole("navigation", { name: "Worktree sessions" });
const activeHost = () =>
	page.locator('.shell-terminal-host[data-active="true"]');
const memoryView = () => page.locator('[data-testid="memory-view"]');
const dashboard = () => page.locator('[data-testid="insights-dashboard"]');

/** The terminal session shown in the active workspace's slot 0. */
async function activeSlotSessionId(): Promise<string> {
	const pane = activeHost()
		.getByTestId("slot-0")
		.locator("[data-terminal-session-id]");
	await expect(pane).toHaveCount(1, { timeout: 15_000 });
	return (await pane.getAttribute("data-terminal-session-id"))!;
}

async function activateMain(name: string): Promise<void> {
	await workspaceSidebar()
		.getByRole("group", { name })
		.getByRole("button", { name: / main$/i })
		.click();
	await expect(workspaceSidebar().getByRole("group", { name })).toHaveAttribute(
		"data-active-workspace",
		"true",
		{ timeout: 10_000 },
	);
}

test.beforeEach(async () => {
	repoA = createTestRepo();
	repoB = createSecondTestRepo();
	userDataDir = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-memws-ud-")),
	);
	whisperRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-memws-wr-")),
	);
	tempHome = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-memws-home-")),
	);
	cpSync(
		join(HERE, "fixtures", "whisper-state-v7.db"),
		join(whisperRoot, "state.db"),
	);
	writeFileSync(join(userDataDir, "settings.json"), enabledSettings);

	app = await electron.launch({
		args: ["out/main/index.js"],
		env: {
			...process.env,
			AI14ALL_E2E: "1",
			AI14ALL_E2E_PICK_PATH: repoA.repoPath,
			AI14ALL_USER_DATA_PATH: userDataDir,
			AI14ALL_WHISPER_STATE_ROOT: whisperRoot,
			HOME: tempHome,
		},
	});
	page = await app.firstWindow({ timeout: 60_000 });
});

test.afterEach(async () => {
	await closeApp(app);
	rmSync(userDataDir, { recursive: true, force: true });
	rmSync(whisperRoot, { recursive: true, force: true });
	rmSync(tempHome, { recursive: true, force: true });
	repoA.cleanup();
	repoB.cleanup();
});

test("terminals in a non-active workspace stay attributed; a closed one is released", async () => {
	test.setTimeout(240_000);
	const nameA = basename(repoA.repoPath);
	const nameB = basename(repoB.repoPath);

	// Workspace A with one live terminal.
	await expect(page.getByRole("button", { name: "Browse" })).toBeVisible({
		timeout: 30_000,
	});
	await page.getByRole("button", { name: "Browse" }).click();
	await expect(page.locator("#repo-path")).toHaveValue(repoA.repoPath);
	await page.getByRole("button", { name: "Load" }).click();
	await expect(
		workspaceSidebar().getByRole("button", { name: / main$/i }),
	).toBeVisible({ timeout: 15_000 });
	await workspaceSidebar()
		.getByRole("button", { name: / main$/i })
		.click();
	const sessionA = await activeSlotSessionId();

	// Workspace B with one live terminal; B stays active from here on.
	await page.getByRole("button", { name: "Load workspace" }).click();
	await expect(
		page.getByRole("dialog", { name: "Load workspace" }),
	).toBeVisible({ timeout: 5_000 });
	await page.getByLabel("Repository path").fill(repoB.repoPath);
	await page.getByRole("button", { name: "Load" }).click();
	await expect(
		workspaceSidebar().getByRole("group", { name: nameB }),
	).toBeVisible({ timeout: 10_000 });
	await activateMain(nameB);
	const sessionB = await activeSlotSessionId();
	expect(sessionB).not.toBe(sessionA);

	// Wait for a renderer report taken while B is active that covers both
	// terminals: two live renderer rows owned by two different workspaces.
	await expect
		.poll(
			async () => {
				const snap = await sampleAndRead(page);
				return snap.terminals
					.filter(
						(t) =>
							t.side === "renderer" &&
							t.state === "live" &&
							t.workspaceId !== null &&
							(t.sessionId === sessionA || t.sessionId === sessionB),
					)
					.map((t) => t.sessionId)
					.sort();
			},
			{ timeout: RENDERER_REPORT_WAIT_MS, intervals: [1_000] },
		)
		.toEqual([sessionA, sessionB].sort());

	// ≥ 3 consecutive samples on that attribution: the orphan streak length.
	const afterSwitch = await takeMoreSamples(page, 4);
	const byKey = (s: Snapshot, side: string, id: string) =>
		s.terminals.find((t) => t.side === side && t.sessionId === id);
	for (const id of [sessionA, sessionB]) {
		expect(byKey(afterSwitch, "renderer", id)?.state).toBe("live");
		expect(byKey(afterSwitch, "main", id)?.state).toBe("live");
	}
	expect(byKey(afterSwitch, "renderer", sessionA)?.workspaceId).not.toBe(
		byKey(afterSwitch, "renderer", sessionB)?.workspaceId,
	);
	expectNoAttributionFindings(afterSwitch);

	// The memory tab's terminals table lists both, live, under their workspace.
	await page.click(".insights-entry-button");
	await expect(dashboard()).toBeVisible();
	await dashboard()
		.getByRole("button", { name: "memory", exact: true })
		.click();
	await expect(memoryView()).toBeVisible();
	const termRows = memoryView().locator(
		'[data-zone="memory-terminals"] .row-term',
	);
	await expect(termRows).toHaveCount(2, { timeout: 15_000 });
	await expect(termRows.locator(".tt-state.live")).toHaveCount(2);
	await expect(termRows.locator(".tt-state.orphan")).toHaveCount(0);
	// Rows sort by total, so compare the workspace cells order-independently.
	const wsCells = (await termRows.locator(".ws").allTextContents()).map((t) =>
		t.replace(/^·\s*/, "").trim(),
	);
	expect(wsCells.sort()).toEqual([nameA, nameB].sort());
	await page.keyboard.press("Escape");
	await expect(dashboard()).toHaveCount(0);

	// Close A's terminal through the slot chrome.
	await activateMain(nameA);
	await expect(await activeSlotSessionId()).toBe(sessionA);
	await activeHost().getByTestId("slot-close-0").click();
	// Closing a running shell always confirms (default setting).
	await expect(page.getByTestId("confirm-dialog")).toBeVisible({
		timeout: 5_000,
	});
	await page.getByTestId("confirm-dialog-confirm").click();
	// The session respawns a fresh shell into the emptied slot; A's original
	// terminal must be gone from every pane.
	await expect(
		page.locator(`[data-terminal-session-id="${sessionA}"]`),
	).toHaveCount(0, { timeout: 10_000 });
	const replacementA = await activeSlotSessionId();
	expect(replacementA).not.toBe(sessionA);

	// A renderer report taken after the close has landed once the replacement
	// shell has a live renderer row.
	await expect
		.poll(
			async () =>
				byKey(await sampleAndRead(page), "renderer", replacementA)?.state ??
				null,
			{ timeout: RENDERER_REPORT_WAIT_MS, intervals: [1_000] },
		)
		.toBe("live");

	// ≥ 3 samples on that report: A's original terminal is released from the
	// renderer registry (so later reports no longer carry it) and never
	// orphaned on either side; B stays live. The run series keeps each
	// terminal's last observation, so release is read from the registry.
	const afterClose = await takeMoreSamples(page, 4);
	await expect
		.poll(
			async () => {
				const snap = await sampleAndRead(page);
				const held = await page.evaluate(
					(id) =>
						(
							window as unknown as {
								__ai14allTerminalRegistry: {
									entries(): { sessionId: string }[];
								};
							}
						).__ai14allTerminalRegistry
							.entries()
							.some((e) => e.sessionId === id),
					sessionA,
				);
				return {
					aHeldInRenderer: held,
					aOrphan: snap.terminals.filter(
						(t) => t.sessionId === sessionA && t.state === "orphan",
					).length,
					bRenderer: byKey(snap, "renderer", sessionB)?.state ?? null,
				};
			},
			{ timeout: 10_000, intervals: [1_000] },
		)
		.toEqual({ aHeldInRenderer: false, aOrphan: 0, bRenderer: "live" });
	expectNoAttributionFindings(afterClose);
});
