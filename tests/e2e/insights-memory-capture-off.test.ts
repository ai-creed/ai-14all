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
 * Store reads use the `sqlite3` CLI (read-only), not better-sqlite3: the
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
	statSync,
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

// Telemetry stays on; only the insights sub-toggle is off, so effective
// capture consent is off and the host never forks a capture worker.
const captureOffSettings = JSON.stringify({
	version: 1,
	usageTelemetry: {
		enabled: true,
		includeUntracked: false,
		chipRange: "week",
		insights: { enabled: false, noticeShown: true },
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

// Fresh launch: setup screen (Browse resolves to AI14ALL_E2E_PICK_PATH, then
// Load). Relaunch: the persisted workspace shows the RestorePrompt instead.
async function bootToMainShell(page: Page): Promise<void> {
	const browse = page.getByRole("button", { name: "Browse" });
	const restore = page.getByRole("button", {
		name: /restore previous workspace/i,
	});
	await expect(browse.or(restore).first()).toBeVisible({ timeout: 30_000 });
	if ((await restore.count()) > 0) {
		await restore.click();
	} else {
		await browse.click();
		await expect(page.locator("#repo-path")).toHaveValue(repo.repoPath);
		await page.getByRole("button", { name: "Load" }).click();
	}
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

/**
 * Query the quit app's store read-only; one row per line, `|`-separated.
 * The macOS sqlite3 CLI's `-readonly` open fails ("unable to open database
 * file") on a WAL database whose -wal/-shm a clean close removed, so with no
 * -wal the store is opened `immutable=1`, which reads the main file and
 * touches nothing. A leftover -wal (hard-killed writer) holds frames immutable would
 * skip, so then a plain `-readonly` open reads them.
 */
function sqlite(sql: string): string {
	const target = existsSync(`${storePath()}-wal`)
		? storePath()
		: `file:${storePath()}?immutable=1`;
	return execFileSync("/usr/bin/sqlite3", ["-readonly", target, sql], {
		encoding: "utf8",
	}).trim();
}

/** Size in bytes, or -1 when the file does not exist. */
function fileSize(path: string): number {
	return existsSync(path) ? statSync(path).size : -1;
}

type StoreSnapshot = {
	dbSize: number;
	dbMtimeMs: number;
	walSize: number;
	userVersion: string;
	countsByKind: string;
	findings: string;
};

/**
 * Snapshot the quit app's store. File stats are taken BEFORE the sqlite3 CLI
 * opens it, so the probe itself can never be what changed them.
 */
function storeSnapshot(): StoreSnapshot {
	const db = statSync(storePath());
	const walSize = fileSize(`${storePath()}-wal`);
	return {
		dbSize: db.size,
		dbMtimeMs: db.mtimeMs,
		walSize,
		userVersion: sqlite("PRAGMA user_version;"),
		countsByKind: sqlite(
			"SELECT kind, COUNT(*) FROM observations GROUP BY kind ORDER BY kind;",
		),
		findings: sqlite(
			"SELECT finding_id, state, last_seen, acknowledged_at FROM memory_findings ORDER BY finding_id;",
		),
	};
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

test("read-only worker never migrates or writes", async () => {
	test.setTimeout(150_000);
	const findingId = await seedFindingAndWaitForOpen(page);

	// Quit with capture on (the capture worker closes the store), then
	// baseline the store from the test process.
	await quitApp();
	const before = storeSnapshot();
	expect(before.userVersion).toBe("4");
	expect(before.findings).toContain(findingId);

	// Relaunch with capture off: no capture worker, so every memory read goes
	// through the read-only worker.
	writeFileSync(join(userDataDir, "settings.json"), captureOffSettings);
	app = await launch();
	page = await app.firstWindow({ timeout: 60_000 });
	await bootToMainShell(page);
	await expect
		.poll(() =>
			page.evaluate(async () => {
				const s = await window.ai14all.insights.memory.getStatus();
				return s.captureOn;
			}),
		)
		.toBe(false);

	// Open the memory view twice; each load is served by the read-only worker.
	for (let i = 0; i < 2; i++) {
		await page.click(".insights-entry-button");
		await expect(dashboard()).toBeVisible();
		await memoryTab().click();
		await expectFindingReadOnly(findingId);
		await page.keyboard.press("Escape");
		await expect(dashboard()).toHaveCount(0);
	}

	await quitApp();
	const after = storeSnapshot();
	// The store is byte-for-byte the same size, never rewritten, at the same
	// schema version, with the same rows.
	expect(after.userVersion).toBe(before.userVersion);
	expect(after.countsByKind).toBe(before.countsByKind);
	expect(after.findings).toBe(before.findings);
	expect(after.dbSize).toBe(before.dbSize);
	expect(after.dbMtimeMs).toBe(before.dbMtimeMs);
	// A read-only connection to a WAL database may create an empty -wal (and a
	// -shm index, which holds no data) when they are missing; it can never
	// append frames. So -wal is unchanged, absent, or empty.
	if (after.walSize !== before.walSize)
		expect(after.walSize).toBeLessThanOrEqual(0);
});
