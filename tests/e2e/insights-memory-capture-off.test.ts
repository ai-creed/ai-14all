/**
 * Memory insights with capture OFF (Tasks 50, 52): stored findings stay
 * readable through the REAL read-only insights worker (Plan decision 2), the
 * acknowledge button is disabled and the badge is hidden (Plan decision 3),
 * nothing is sampled after consent goes off, and the read-only worker never
 * migrates or writes the store.
 *
 * Harness copied from tests/e2e/insights-memory.test.ts: the REAL built app
 * with isolated AI14ALL_USER_DATA_PATH / AI14ALL_WHISPER_STATE_ROOT / HOME and
 * telemetry + insights ON at launch. Samples and the finding come from the
 * AI14ALL_E2E seams `__insightsTest.memorySample()` / `.seedMemoryFinding()`.
 *
 * Store reads use the `sqlite3` CLI (`-readonly`), not better-sqlite3: the
 * e2e global setup rebuilds better-sqlite3 for Electron's ABI, so the Node
 * Playwright process cannot load it. The app is always quit first, so the
 * CLI never races a live connection.
 */
import {
	test,
	expect,
	_electron as electron,
	type ElectronApplication,
	type Page,
} from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createTestRepo, type TestRepo } from "./fixtures/create-test-repo";
import { closeApp } from "./fixtures/close-app";

const HERE = dirname(fileURLToPath(import.meta.url)); // ESM-safe; no __dirname

const enabledSettings = JSON.stringify({
	version: 1,
	usageTelemetry: {
		enabled: true,
		includeUntracked: false,
		chipRange: "week",
		insights: { enabled: true, noticeShown: true },
	},
});

let app: ElectronApplication | undefined;
let page: Page;
let repo: TestRepo;
let userDataDir: string;
let whisperRoot: string;
let tempHome: string;

const storePath = () => join(userDataDir, "insights", "insights.db");

const launch = (): Promise<ElectronApplication> =>
	electron.launch({
		args: ["out/main/index.js"],
		env: {
			...process.env,
			AI14ALL_E2E: "1",
			AI14ALL_E2E_PICK_PATH: repo.repoPath,
			AI14ALL_USER_DATA_PATH: userDataDir,
			AI14ALL_WHISPER_STATE_ROOT: whisperRoot,
			HOME: tempHome,
		},
	});

async function bootToMainShell(page: Page): Promise<void> {
	await expect(page.getByRole("button", { name: "Browse" })).toBeVisible({
		timeout: 30_000,
	});
	await page.getByRole("button", { name: "Browse" }).click();
	await expect(page.locator("#repo-path")).toHaveValue(repo.repoPath);
	await page.getByRole("button", { name: "Load" }).click();
	await expect(
		page.locator("main.shell-app:not(.shell-app--setup)"),
	).toBeVisible({ timeout: 30_000 });
}

/**
 * Take one main memory sample, then report how many points the newest run
 * holds. The sampler ignores `sampleNow()` until capture is on and its first
 * async private-bytes read has resolved, so callers poll this.
 */
async function sampleAndCount(page: Page): Promise<number> {
	return page.evaluate(async () => {
		await window.ai14all.__insightsTest!.memorySample();
		const memory = window.ai14all.insights.memory;
		const runs = await memory.runs();
		if (!runs.ok || runs.data.length === 0) return 0;
		const series = await memory.series(runs.data[0].appRunId, "run");
		return series.ok ? series.data.points.length : 0;
	});
}

/** Sample until the current run holds at least `min` stored points. */
async function takeSamples(page: Page, min: number): Promise<void> {
	await expect
		.poll(() => sampleAndCount(page), { timeout: 15_000, intervals: [500] })
		.toBeGreaterThanOrEqual(min);
}

/** Wait until main reports capture on with a loaded status snapshot. */
async function waitForMemoryStatus(page: Page): Promise<void> {
	await expect
		.poll(
			() =>
				page.evaluate(async () => {
					const s = await window.ai14all.insights.memory.getStatus();
					return s.captureOn && s.status !== null;
				}),
			{ timeout: 15_000, intervals: [250] },
		)
		.toBe(true);
}

type WarningLine = { event: string; rule: string; findingId: string };

function readWarningLines(): WarningLine[] {
	const file = join(userDataDir, "logs", "memory-warnings.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.flatMap((l) => {
			// A line can be mid-append when the poll reads it; skip it this round.
			try {
				return [JSON.parse(l) as WarningLine];
			} catch {
				return [];
			}
		});
}

/**
 * Seed the deterministic orphan-terminal finding (after a real sample, so it
 * lands on the current run) and return its id from the JSONL `open` line.
 */
async function seedFindingAndWaitForOpen(page: Page): Promise<string> {
	await takeSamples(page, 1);
	await waitForMemoryStatus(page);
	const res = await page.evaluate(() =>
		window.ai14all.__insightsTest!.seedMemoryFinding(),
	);
	expect(res.ok).toBe(true);
	await expect
		.poll(
			() =>
				readWarningLines().find(
					(l) => l.event === "open" && l.rule === "orphan-terminal",
				)?.findingId ?? null,
			{ timeout: 10_000 },
		)
		.not.toBeNull();
	return readWarningLines().find(
		(l) => l.event === "open" && l.rule === "orphan-terminal",
	)!.findingId;
}

/** Query the quit app's store read-only; one row per line, `|`-separated. */
function sqlite(sql: string): string {
	return execFileSync("/usr/bin/sqlite3", ["-readonly", storePath(), sql], {
		encoding: "utf8",
	}).trim();
}

async function quitApp(): Promise<void> {
	await closeApp(app);
	app = undefined;
}

const dot = () => page.locator(".insights-entry-button__dot");
const memoryView = () => page.locator('[data-testid="memory-view"]');
const dashboard = () => page.locator('[data-testid="insights-dashboard"]');
const settingsDialog = () => page.getByTestId("settings-dialog");
const insightsCheckbox = () =>
	settingsDialog().getByRole("checkbox", { name: "usage insights" });
const memoryTab = () =>
	dashboard().getByRole("button", { name: "memory", exact: true });

/** The seeded finding row: listed, with `acknowledge` present but disabled. */
async function expectFindingReadOnly(findingId: string): Promise<void> {
	await expect(memoryView()).toContainText("memory capture is off", {
		timeout: 15_000,
	});
	const row = memoryView()
		.locator(".ref")
		.filter({ has: page.locator("code", { hasText: findingId }) });
	await expect(row).toBeVisible({ timeout: 15_000 });
	await expect(
		row.getByRole("button", { name: "acknowledge", exact: true }),
	).toBeDisabled();
}

test.beforeEach(async () => {
	repo = createTestRepo();
	userDataDir = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-memoff-ud-")),
	);
	whisperRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-memoff-wr-")),
	);
	tempHome = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-memoff-home-")),
	);
	cpSync(
		join(HERE, "fixtures", "whisper-state-v7.db"),
		join(whisperRoot, "state.db"),
	);
	writeFileSync(join(userDataDir, "settings.json"), enabledSettings);

	app = await launch();
	page = await app.firstWindow({ timeout: 60_000 });
	await bootToMainShell(page);
});

test.afterEach(async () => {
	await closeApp(app);
	app = undefined;
	rmSync(userDataDir, { recursive: true, force: true });
	rmSync(whisperRoot, { recursive: true, force: true });
	rmSync(tempHome, { recursive: true, force: true });
	repo.cleanup();
});

test("findings stay readable with capture off", async () => {
	test.setTimeout(150_000);
	const findingId = await seedFindingAndWaitForOpen(page);
	await expect(
		page.locator('.insights-entry-button__dot[data-level="critical"]'),
	).toBeVisible({ timeout: 10_000 });

	// Turn capture off through the real Settings control (settings:write →
	// applyInsightsConsent → host.setEnabled(false), which kills the worker).
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await expect(insightsCheckbox()).toBeChecked();
	await insightsCheckbox().uncheck();
	await expect
		.poll(() =>
			page.evaluate(async () => {
				const s = await window.ai14all.insights.memory.getStatus();
				return s.captureOn;
			}),
		)
		.toBe(false);
	const consentOffAt = Date.now();
	await settingsDialog().getByRole("button", { name: "Close" }).click();
	await expect(settingsDialog()).toHaveCount(0);

	// Badge hidden while capture is off, even with an open critical finding.
	await expect(dot()).toHaveCount(0, { timeout: 10_000 });

	await page.click(".insights-entry-button");
	await expect(dashboard()).toBeVisible();
	await memoryTab().click();
	await expect(memoryView()).toBeVisible();
	await expectFindingReadOnly(findingId);

	// One sampler interval (30 s) plus margin with the view open: nothing
	// turns capture back on, and the idle read-only worker (30 s) is gone, so
	// re-selecting the tab forks a fresh one that still serves the finding.
	await page.waitForTimeout(35_000);
	await dashboard()
		.getByRole("button", { name: "overview", exact: true })
		.click();
	await expect(memoryView()).toHaveCount(0);
	await memoryTab().click();
	await expectFindingReadOnly(findingId);
	await expect(dot()).toHaveCount(0);

	// Settings still shows capture off. The dashboard overlay covers the
	// sidebar gear, so close it first.
	await page.keyboard.press("Escape");
	await expect(dashboard()).toHaveCount(0);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await expect(insightsCheckbox()).not.toBeChecked();
	await settingsDialog().getByRole("button", { name: "Close" }).click();

	await quitApp();
	const lateSamples = sqlite(
		`SELECT COUNT(*) FROM observations WHERE kind = 'app.memory' AND event_ts > ${consentOffAt};`,
	);
	expect(lateSamples).toBe("0");
	// Sanity: the store did hold samples from before consent went off.
	expect(
		Number(
			sqlite("SELECT COUNT(*) FROM observations WHERE kind = 'app.memory';"),
		),
	).toBeGreaterThan(0);
});
