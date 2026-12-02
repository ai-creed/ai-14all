/**
 * Memory insights end-to-end coverage (Task 49): the dashboard's `memory`
 * view rendering REAL samples, the chip-bar badge lighting on a seeded
 * critical finding and clearing on acknowledge, the badge routing to the
 * memory tab (including into a detached dashboard on `overview`), and the
 * `memory-warnings.jsonl` open / acknowledged lines.
 *
 * Harness copied from tests/e2e/insights-dashboard.test.ts: the REAL built
 * app with isolated AI14ALL_USER_DATA_PATH / AI14ALL_WHISPER_STATE_ROOT and
 * telemetry + insights ON (noticeShown: true keeps the first-capture notice
 * out of the chip bar). Samples and the finding come from the AI14ALL_E2E
 * seams `__insightsTest.memorySample()` / `.seedMemoryFinding()`.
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

let app: ElectronApplication;
let page: Page;
let repo: TestRepo;
let userDataDir: string;
let whisperRoot: string;
let tempHome: string;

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
 * Take one main memory sample, then report how many points and terminal rows
 * the newest run holds. The sampler ignores `sampleNow()` until capture is on
 * and its first async private-bytes read has resolved, and terminal rows need
 * the PTY, the renderer registry and a renderer report, so callers poll this.
 */
async function sampleAndCount(
	page: Page,
): Promise<{ points: number; terminals: number }> {
	return page.evaluate(async () => {
		await window.ai14all.__insightsTest!.memorySample();
		const memory = window.ai14all.insights.memory;
		const runs = await memory.runs();
		if (!runs.ok || runs.data.length === 0) return { points: 0, terminals: 0 };
		const series = await memory.series(runs.data[0].appRunId, "run");
		return series.ok
			? {
					points: series.data.points.length,
					terminals: series.data.terminals.length,
				}
			: { points: 0, terminals: 0 };
	});
}

/** Sample until the current run holds at least `min` stored points. */
async function takeSamples(page: Page, min: number): Promise<void> {
	await expect
		.poll(async () => (await sampleAndCount(page)).points, {
			timeout: 15_000,
			intervals: [500],
		})
		.toBeGreaterThanOrEqual(min);
}

/** Sample until the current run's series carries at least one terminal row. */
async function waitForTerminalRows(page: Page): Promise<void> {
	await expect
		.poll(async () => (await sampleAndCount(page)).terminals, {
			timeout: 15_000,
			intervals: [500],
		})
		.toBeGreaterThan(0);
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

async function seedFinding(page: Page): Promise<void> {
	const res = await page.evaluate(() =>
		window.ai14all.__insightsTest!.seedMemoryFinding(),
	);
	expect(res.ok).toBe(true);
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

const dot = () => page.locator(".insights-entry-button__dot");
const criticalDot = () =>
	page.locator('.insights-entry-button__dot[data-level="critical"]');
const memoryView = () => page.locator('[data-testid="memory-view"]');
const dashboard = () => page.locator('[data-testid="insights-dashboard"]');

test.beforeEach(async () => {
	repo = createTestRepo();
	userDataDir = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-mem-ud-")),
	);
	whisperRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-mem-wr-")),
	);
	tempHome = realpathSync(
		mkdtempSync(join(tmpdir(), "ofa-insights-mem-home-")),
	);
	cpSync(
		join(HERE, "fixtures", "whisper-state-v7.db"),
		join(whisperRoot, "state.db"),
	);
	writeFileSync(join(userDataDir, "settings.json"), enabledSettings);

	app = await launch();
	page = await app.firstWindow({ timeout: 60_000 });
	await bootToMainShell(page);
	// One terminal open: the default slot's xterm.
	await page
		.getByTestId("slot-0")
		.locator(".xterm-helper-textarea")
		.waitFor({ state: "attached", timeout: 15_000 });
});

test.afterEach(async () => {
	await closeApp(app);
	rmSync(userDataDir, { recursive: true, force: true });
	rmSync(whisperRoot, { recursive: true, force: true });
	rmSync(tempHome, { recursive: true, force: true });
	repo.cleanup();
});

test("memory view renders with samples", async () => {
	await takeSamples(page, 2);
	await waitForTerminalRows(page);

	await page.click(".insights-entry-button");
	await expect(dashboard()).toBeVisible();
	await dashboard()
		.getByRole("button", { name: "memory", exact: true })
		.click();

	await expect(memoryView()).toBeVisible();
	await expect(memoryView()).toHaveClass(/state-live/, { timeout: 15_000 });
	// Non-empty chart: the app-total line has a drawn path.
	await expect(
		memoryView().locator("svg.mem-chart path.total"),
	).toHaveAttribute("d", /\S/);
	await expect(
		memoryView().locator('[data-zone="memory-run"] .mem-none'),
	).toHaveCount(0);
	// Terminals table: at least one terminal row for the open slot.
	await expect(
		memoryView().locator('[data-zone="memory-terminals"] .row-term').first(),
	).toBeVisible();
	// Value tags: every value is labelled measured / estimated / approximate.
	await expect(memoryView().locator(".idb-stats--mem")).toContainText(
		/app memory now · (measured|approximate)/,
	);
	await expect(memoryView().locator(".idb-stats--mem")).toContainText(
		"terminals · est.",
	);
	// The chart header derives its quality from the stored points. The first
	// footprint probe only applies to samples after it, so the first sample's
	// GPU/helper values are approximate and the whole-run chart must say so.
	const chartQuality = await page.evaluate(async () => {
		const memory = window.ai14all.insights.memory;
		const runs = await memory.runs();
		if (!runs.ok) return null;
		const series = await memory.series(runs.data[0].appRunId, "run");
		if (!series.ok) return null;
		return series.data.points.some((p) =>
			Object.values(p.series).some((s) => s?.label === "approximate"),
		)
			? "approximate"
			: "measured";
	});
	expect(chartQuality).toBe("approximate");
	await expect(
		memoryView().locator('[data-zone="memory-run"] .idb-cell-h .k'),
	).toHaveText(`app memory · ${chartQuality}`);
});

test("badge lights on a seeded critical finding and clears on acknowledge", async () => {
	// A real sample first, so the seed lands on the current run.
	await takeSamples(page, 1);
	// Status loaded with capture on and nothing open: no dot yet.
	await waitForMemoryStatus(page);
	await expect(dot()).toHaveCount(0);
	await seedFinding(page);

	await expect(criticalDot()).toBeVisible({ timeout: 10_000 });
	await expect(page.locator(".insights-entry-button")).toHaveAttribute(
		"aria-label",
		/1 critical finding/,
	);

	// With a badge, the chip routes straight to the memory tab.
	await page.click(".insights-entry-button");
	await expect(memoryView()).toBeVisible({ timeout: 10_000 });
	await expect(
		dashboard().getByRole("button", { name: "memory", exact: true }),
	).toHaveClass(/\bon\b/);

	const ack = memoryView().getByRole("button", {
		name: "acknowledge",
		exact: true,
	});
	await expect(ack).toBeVisible({ timeout: 15_000 });
	await ack.click();

	await expect(dot()).toHaveCount(0, { timeout: 10_000 });
	await expect(
		memoryView().getByRole("button", { name: "acknowledged", exact: true }),
	).toBeVisible({ timeout: 10_000 });
});

// Carried routing case. The overlay variant (overlay already open on
// `overview`, badge click switches it to `memory`) is not reachable by a
// user: the overlay is portalled over the whole main column, chip bar
// included, so the badge chip cannot be clicked while it is open. The
// reachable variant is a detached dashboard already on `overview`: the badge
// in the main window routes into it (`openMemory` → target "window").
test("badge chip switches a detached dashboard on overview to the memory tab", async () => {
	await takeSamples(page, 1);

	await page.click(".insights-entry-button");
	const [dash] = await Promise.all([
		app.waitForEvent("window"),
		page.click('[title="Detach into its own window"]'),
	]);
	await expect(dashboard()).toHaveCount(0);
	const detached = dash.locator('[data-testid="insights-dashboard"]');
	await expect(detached).toBeVisible();
	await expect(
		detached.getByRole("button", { name: "overview", exact: true }),
	).toHaveClass(/\bon\b/);
	await expect(dash.locator('[data-testid="memory-view"]')).toHaveCount(0);

	await seedFinding(page);
	await expect(criticalDot()).toBeVisible({ timeout: 10_000 });

	await page.click(".insights-entry-button");
	await expect(dash.locator('[data-testid="memory-view"]')).toBeVisible({
		timeout: 10_000,
	});
	await expect(
		detached.getByRole("button", { name: "memory", exact: true }),
	).toHaveClass(/\bon\b/);
	// The detached window took the request; the main window stays as it was.
	await expect(dashboard()).toHaveCount(0);
	expect(app.windows()).toHaveLength(2);
});

test("memory-warnings.jsonl gets the open line", async () => {
	await takeSamples(page, 1);
	await seedFinding(page);

	await expect
		.poll(
			() =>
				readWarningLines().find(
					(l) => l.event === "open" && l.rule === "orphan-terminal",
				) ?? null,
			{ timeout: 10_000 },
		)
		.not.toBeNull();
	const opened = readWarningLines().find(
		(l) => l.event === "open" && l.rule === "orphan-terminal",
	)!;

	await expect(criticalDot()).toBeVisible({ timeout: 10_000 });
	await page.click(".insights-entry-button");
	await memoryView()
		.getByRole("button", { name: "acknowledge", exact: true })
		.click({ timeout: 15_000 });

	await expect
		.poll(
			() =>
				readWarningLines().some(
					(l) => l.event === "acknowledged" && l.findingId === opened.findingId,
				),
			{ timeout: 10_000 },
		)
		.toBe(true);
});
