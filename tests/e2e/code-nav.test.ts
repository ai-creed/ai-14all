import {
	test,
	expect,
	_electron as electron,
	type ElectronApplication,
	type Page,
} from "@playwright/test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createTestRepo, type TestRepo } from "./fixtures/create-test-repo";
import { closeApp } from "./fixtures/close-app";
import { ensureReviewOverlayOpen } from "./helpers/review-overlay";
import {
	makeCortexFixtureDb,
	type CortexFixture,
} from "../unit/code-nav/helpers/make-cortex-fixture-db";

let app: ElectronApplication | undefined;
let page: Page;
let testRepo: TestRepo;
let persistedStateDir: string;
let cortexCacheRoot: string;
let codeNavCacheRoot: string;
let userDataDir: string;

const REPO_KEY = "e2e-cn-repo";
const WT_KEY = "e2e-cn-wt";
let cortexDbPath: string;

type FixtureFunction = NonNullable<CortexFixture["functions"]>[number];

// Function rows mirror the seeded fixture files above (1-indexed, inclusive).
const BASE_FUNCTIONS: FixtureFunction[] = [
	{
		qualified_name: "parseConfig",
		file: "src/utils.ts",
		line: 1,
		col: 1,
		end_line: 3,
		end_col: 1,
		exported: 1,
	},
	{
		qualified_name: "parseConfig",
		file: "src/utils2.ts",
		line: 1,
		col: 1,
		end_line: 3,
		end_col: 1,
		exported: 1,
	},
	{
		qualified_name: "render",
		file: "src/index.ts",
		line: 5,
		col: 1,
		end_line: 8,
		end_col: 1,
		exported: 1,
	},
	{
		qualified_name: "Cli",
		file: "src/cli.ts",
		line: 1,
		col: 1,
		end_line: 5,
		end_col: 1,
		exported: 1,
	},
	{
		qualified_name: "Cli.parse",
		file: "src/cli.ts",
		line: 2,
		col: 3,
		end_line: 4,
		end_col: 3,
		exported: 1,
	},
];
const BASE_CALLS = [
	{
		from_key: "src/index.ts::render",
		to_key: "src/utils.ts::parseConfig",
		kind: "call",
		site_line: 6,
		site_col: 10,
		site_end_line: 6,
		site_end_col: 26,
	},
	{
		from_key: "src/index.ts::render",
		to_key: "::parse",
		kind: "method",
		site_line: 7,
		site_col: 3,
		site_end_line: 7,
		site_end_col: 23,
	},
];

/**
 * (Re)write the cortex v3.1 store the app ingests. Re-seeding with a newer
 * `indexedAt` under the same fingerprint simulates a dirty-worktree reindex
 * done by `ai-cortex` outside the app (CLI or an agent's MCP rehydrate).
 */
function seedCortexStore(
	extra: {
		functions?: FixtureFunction[];
		indexedAt?: string;
		dirtyAtIndex?: string;
	} = {},
): void {
	makeCortexFixtureDb(cortexDbPath, {
		meta: {
			schemaVersion: "3.1",
			fingerprint: "e2e-fp",
			indexedAt: extra.indexedAt ?? "2026-06-04T00:00:00Z",
			dirtyAtIndex: extra.dirtyAtIndex ?? "0",
			worktreePath: testRepo.worktreePath,
			repoKey: REPO_KEY,
			worktreeKey: WT_KEY,
		},
		functions: [...BASE_FUNCTIONS, ...(extra.functions ?? [])],
		calls: BASE_CALLS,
		imports: [
			{ from_path: "src/index.ts", to_path: "src/utils.ts" },
			{ from_path: "src/index.ts", to_path: "src/cli.ts" },
		],
		files: [
			{ path: "src/utils.ts", kind: "file" },
			{ path: "src/utils2.ts", kind: "file" },
			{ path: "src/index.ts", kind: "file" },
			{ path: "src/cli.ts", kind: "file" },
		],
	});
}

test.beforeAll(async () => {
	testRepo = createTestRepo();
	persistedStateDir = realpathSync(
		mkdtempSync(join(tmpdir(), "code-nav-e2e-state-")),
	);
	cortexCacheRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "code-nav-e2e-cortex-")),
	);
	codeNavCacheRoot = realpathSync(
		mkdtempSync(join(tmpdir(), "code-nav-e2e-svc-")),
	);

	// Seed the linked feature-a worktree with src/utils.ts so the fixture cortex
	// index has a real file to point at.
	writeFileSync(
		join(testRepo.worktreePath, "src", "utils.ts"),
		"export function parseConfig(input) {\n  return JSON.parse(input);\n}\n",
	);
	// A second definition of parseConfig so Go to Definition has MULTIPLE ranked
	// results (exercises gotoLocation:"goto" jump-to-best + ⌥F12 peek-the-list).
	writeFileSync(
		join(testRepo.worktreePath, "src", "utils2.ts"),
		"export function parseConfig() {\n  return { v: 2 };\n}\n",
	);

	// A class with a method so Go to Definition on a METHOD call (bare name +
	// receiver) has a real target.
	writeFileSync(
		join(testRepo.worktreePath, "src", "cli.ts"),
		[
			"export class Cli {",
			"  parse(input) {",
			"    return input;",
			"  }",
			"}",
			"",
		].join("\n"),
	);

	// Overwrite src/index.ts with a parseConfig caller plus a `path:line`
	// comment so the spec's acceptance flows have real UI to exercise:
	// - line 1 carries `src/utils.ts:1` for DocumentLinkProvider to turn into a
	//   cortex:// link (test: diff-link click → nav).
	// - line 6 carries the parseConfig identifier for DefinitionProvider
	//   (test: cmd+click → reveal definition → nav).
	// - line 7 carries a method call (`new Cli().parse`) for the receiver hint.
	writeFileSync(
		join(testRepo.worktreePath, "src", "index.ts"),
		[
			"// helper at src/utils.ts:1",
			'import { parseConfig } from "./utils";',
			'import { Cli } from "./cli";',
			"",
			"export function render() {",
			'  return parseConfig("{}");',
			'  new Cli().parse("x");',
			"}",
			"",
		].join("\n"),
	);

	// Build a cortex store describing parseConfig in src/utils.ts, Cli.parse in
	// src/cli.ts, and the render caller in src/index.ts.
	cortexDbPath = join(cortexCacheRoot, REPO_KEY, `${WT_KEY}.db`);

	// Pre-seed cortex sidecar so CortexKeyResolver maps worktreePath → keys.
	mkdirSync(join(cortexCacheRoot, REPO_KEY), { recursive: true });
	// Build a cortex v3.1 `.db` (the new source) the app's e2e ingest reads.
	seedCortexStore();
	writeFileSync(
		join(cortexCacheRoot, REPO_KEY, `${WT_KEY}.meta.json`),
		JSON.stringify({
			worktreePath: testRepo.worktreePath,
			repoKey: REPO_KEY,
			worktreeKey: WT_KEY,
			fingerprint: "e2e-fp",
		}),
	);

	// The code-nav SQLite mirror is ingested via the app's e2e-only IPC after
	// launch so the better-sqlite3 binary loaded matches Electron's ABI.
	mkdirSync(join(codeNavCacheRoot, REPO_KEY), { recursive: true });

	// Isolate userData AND enable the cortex plugin. Code-nav IPC is gated on
	// pluginConfig cortex.enabled (default false), so in a clean environment (CI)
	// the handlers return [] and every code-nav assertion fails. Previously this
	// test relied on the dev's default-userData config happening to have cortex
	// enabled, which passed locally but failed in CI.
	userDataDir = realpathSync(
		mkdtempSync(join(tmpdir(), "code-nav-e2e-userdata-")),
	);
	// `install_path` points at a file that does not exist so the resolver reports
	// ai-cortex as not installed: the app's rehydrate-on-watch-start must NOT
	// spawn the real CLI against this throwaway repo (it would write a second
	// sidecar for the same worktreePath and race the seeded fixture keys). The
	// code-nav gate reads only `enabled`, so navigation stays live.
	writeFileSync(
		join(userDataDir, "config.toml"),
		[
			"[plugins.cortex]",
			"enabled = true",
			`install_path = "${join(userDataDir, "no-such-ai-cortex")}"`,
			"",
		].join("\n"),
	);

	app = await electron.launch({
		args: ["out/main/index.js"],
		env: {
			...process.env,
			AI14ALL_E2E: "1",
			AI14ALL_E2E_PICK_PATH: testRepo.repoPath,
			AI14ALL_USER_DATA_PATH: userDataDir,
			AI14ALL_WORKSPACE_STATE_PATH: join(
				persistedStateDir,
				"workspace-state.json",
			),
			AI14ALL_CORTEX_CACHE_ROOT: cortexCacheRoot,
			AI14ALL_CODE_NAV_CACHE_ROOT: codeNavCacheRoot,
		},
	});
	page = await app.firstWindow({ timeout: 60_000 });

	// Drive the e2e-only IPC to ingest our seeded cortex JSON into the
	// code-nav SQLite mirror using Electron's better-sqlite3 binary.
	await page.evaluate(
		async (args) =>
			await (
				window as unknown as {
					__codeNavE2eIngest: (a: unknown) => Promise<unknown>;
				}
			).__codeNavE2eIngest(args),
		{
			cortexDbPath: join(cortexCacheRoot, REPO_KEY, `${WT_KEY}.db`),
			dbPath: join(codeNavCacheRoot, REPO_KEY, `${WT_KEY}.sqlite`),
		},
	);
}, 90_000);

test.afterAll(async () => {
	try {
		await closeApp(app);
	} finally {
		rmSync(persistedStateDir, { recursive: true, force: true });
		rmSync(cortexCacheRoot, { recursive: true, force: true });
		rmSync(codeNavCacheRoot, { recursive: true, force: true });
		rmSync(userDataDir, { recursive: true, force: true });
		testRepo?.cleanup();
	}
});

test.describe.serial("Code navigation MVP", () => {
	test("preload exposes window.ai14all.codeNav surface", async () => {
		const surface = await page.evaluate(() => {
			const cn = (
				window as unknown as {
					ai14all?: { codeNav?: Record<string, unknown> };
				}
			).ai14all?.codeNav;
			if (!cn) return null;
			return Object.keys(cn).sort();
		});
		expect(surface).toEqual(
			expect.arrayContaining([
				"findDefinitions",
				"findCallees",
				"findCallers",
				"findReferences",
				"searchSymbols",
				"getFileImports",
				"getWorktreeStatus",
				"listFiles",
				"refreshWorktree",
				"watchWorktree",
				"unwatchWorktree",
				"onWorktreeIndexRefreshed",
			]),
		);
	});

	test("IPC trust boundary: zod-strict schemas reject smuggled keys (regression: smuggled worktreePath must throw)", async () => {
		const rejected = await page.evaluate(async () => {
			try {
				await (
					window as unknown as {
						ai14all: {
							codeNav: {
								findDefinitions(args: unknown): Promise<unknown>;
							};
						};
					}
				).ai14all.codeNav.findDefinitions({
					workspaceId: "ws1",
					worktreeId: "wt1",
					name: "foo",
					worktreePath: "/etc",
				});
				return false;
			} catch {
				return true;
			}
		});
		expect(rejected).toBe(true);
	});

	test("Cmd+T opens Files tab in Symbols mode and navigates to a symbol", async () => {
		// Load the repository so worktree nav is populated.
		const repoInput = page.locator("#repo-path");
		if (await repoInput.isVisible().catch(() => false)) {
			await repoInput.fill(testRepo.repoPath);
			await page.getByRole("button", { name: "Load" }).click();
		}
		const nav = page.getByRole("navigation", { name: "Worktree sessions" });
		await expect(nav.getByRole("button", { name: /feature-a/i })).toBeVisible({
			timeout: 15_000,
		});
		await nav.getByRole("button", { name: /feature-a/i }).click();
		await ensureReviewOverlayOpen(page);

		// CodeNavHygiene publishes the active ref only once the review chrome is
		// expanded (verified above).
		await page.waitForFunction(
			() =>
				Boolean(
					(window as unknown as { __codeNavTestRef?: object }).__codeNavTestRef,
				),
			{ timeout: 10_000 },
		);

		// Sanity: the IPC chain returns our seeded parseConfig row for live ids.
		// Poll rather than read once: the active ref publish and the cortex-store
		// ingest both settle asynchronously after the overlay opens, so the first
		// searchSymbols can momentarily return [] before the mirror is queryable.
		await expect
			.poll(
				async () =>
					page.evaluate(async () => {
						const ref = (
							window as unknown as {
								__codeNavTestRef: { workspaceId: string; worktreeId: string };
							}
						).__codeNavTestRef;
						const rows = await (
							window as unknown as {
								ai14all: {
									codeNav: {
										searchSymbols(
											args: unknown,
										): Promise<Array<{ bare_name: string }>>;
									};
								};
							}
						).ai14all.codeNav.searchSymbols({
							workspaceId: ref.workspaceId,
							worktreeId: ref.worktreeId,
							query: "pars",
							limit: 50,
						});
						return rows.some((r) => r.bare_name === "parseConfig");
					}),
				{
					timeout: 15_000,
					message: "searchSymbols should return the seeded parseConfig row",
				},
			)
			.toBe(true);

		// Put the rail in Changes mode first — Cmd+T must switch BACK to Files and
		// into Symbols sub-mode from any tab (spec edge case 5).
		await page.getByRole("tab", { name: "Changes" }).click();

		// Cmd+T (Mac) / Ctrl+T (other).
		const isMac = process.platform === "darwin";
		await page.keyboard.press(isMac ? "Meta+t" : "Control+t");

		// Files tab is now selected and the symbol search input is focused.
		await expect(page.getByRole("tab", { name: "Files" })).toHaveAttribute(
			"aria-selected",
			"true",
			{ timeout: 5_000 },
		);
		await expect(page.getByTestId("symbol-search-input")).toBeFocused({
			timeout: 5_000,
		});

		// Type a fuzzy prefix matching the seeded parseConfig symbols.
		await page.keyboard.type("pars");
		await expect(
			page.getByRole("option").filter({ hasText: "parseConfig" }).first(),
		).toBeVisible({ timeout: 5_000 });

		// ArrowDown + Enter routes through NavRouter (source "palette") into the
		// overlay's editor; the overlay stays OPEN (navigation target is inside it).
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Enter");

		await expect(page.getByTestId("review-expanded-portal")).toBeVisible();
		await page.waitForFunction(
			() => (document.body.textContent ?? "").includes("utils"),
			{ timeout: 5_000 },
		);

		// Return the rail to Files browse mode so later serial tests start clean.
		// Assert via real Files-mode signals: the body wrapper becomes visible
		// (it carries `hidden` in Symbols mode) and the shared input's placeholder
		// flips back to "Search files…".
		await page.getByTestId("files-pane-mode-files").click();
		await expect(page.getByTestId("files-pane-body")).toBeVisible({
			timeout: 5_000,
		});
		await expect(page.getByTestId("symbol-search-input")).toHaveAttribute(
			"placeholder",
			"Search files…",
		);
	});

	test("Go to Definition on parseConfig navigates to its definition file (spec §419)", async () => {
		// Drives the exact Monaco action cmd+click / right-click "Go to
		// Definition" invokes: gotodefinitionatposition contribution →
		// our DefinitionProvider → cortex:// Location → registerEditorOpener →
		// NavRouter.navigate → reducer → InlineEditor swaps to the def file.
		await ensureReviewOverlayOpen(page);

		// Park the InlineEditor on src/index.ts via the same NavRouter the
		// palette uses (the chip-bar UI isn't wired for nav in the MVP).
		const setupOk = await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { workspaceId: string; worktreeId: string };
				}
			).__codeNavTestRef;
			const router = (
				window as unknown as {
					__codeNavTestRouter?: {
						navigate(t: {
							source: string;
							workspaceId: string;
							worktreeId: string;
							file: string;
							line: number;
						}): Promise<void>;
					};
				}
			).__codeNavTestRouter;
			if (!ref || !router) return false;
			await router.navigate({
				source: "palette",
				workspaceId: ref.workspaceId,
				worktreeId: ref.worktreeId,
				file: "src/index.ts",
				line: 1,
			});
			return true;
		});
		expect(setupOk).toBe(true);

		await expect(page.getByTestId("inline-editor")).toBeVisible({
			timeout: 10_000,
		});
		await page.waitForFunction(
			() => {
				const editor = (
					window as unknown as {
						__codeNavTestInlineEditor?: {
							getModel(): { getValue(): string } | null;
						};
					}
				).__codeNavTestInlineEditor;
				return Boolean(
					editor
						?.getModel()
						?.getValue()
						.includes('import { parseConfig } from "./utils"'),
				);
			},
			{ timeout: 10_000 },
		);

		// Run the real "Go to Definition" command on the parseConfig identifier
		// (line 6, `return parseConfig("{}")`). This invokes our DefinitionProvider,
		// which resolves the symbol to a cortex:// Location (captured on
		// window.__codeNavTestLastDefUri).
		const word = await page.evaluate(() => {
			const editor = (
				window as unknown as {
					__codeNavTestInlineEditor?: {
						setPosition(p: { lineNumber: number; column: number }): void;
						getModel(): {
							getWordAtPosition(p: {
								lineNumber: number;
								column: number;
							}): { word: string } | null;
						} | null;
						trigger(source: string, handlerId: string, payload: unknown): void;
					};
				}
			).__codeNavTestInlineEditor;
			if (!editor) return "no-editor";
			const pos = { lineNumber: 6, column: 12 };
			editor.setPosition(pos);
			const w = editor.getModel()?.getWordAtPosition(pos)?.word;
			editor.trigger("menu", "editor.action.revealDefinition", {});
			return w ?? "no-word";
		});
		expect(word).toBe("parseConfig");

		// Open the provider's cortex:// result through the editor's real
		// ICodeEditorService exactly as Monaco's _openReference does, exercising
		// the chain the fix repairs: registerEditorOpener → NavRouter.navigate →
		// reducer → main-pane swap. (Headless can't reliably complete Monaco's
		// command past its async definition query; the open step it would take is
		// confirmed by monaco source to call this same ICodeEditorService method.)
		await expect
			.poll(
				() =>
					page.evaluate(
						() =>
							(window as unknown as { __codeNavTestLastDefUri?: string })
								.__codeNavTestLastDefUri ?? null,
					),
				{ timeout: 10_000 },
			)
			.not.toBeNull();
		const opened = await page.evaluate(() => {
			const w = window as unknown as {
				__codeNavTestInlineEditor?: {
					_codeEditorService?: {
						openCodeEditor: (i: unknown, s: unknown, b: unknown) => unknown;
					};
				};
				__codeNavTestLastDefUri?: string;
				monaco?: { Uri: { parse(s: string): unknown } };
			};
			const editor = w.__codeNavTestInlineEditor;
			const uri = w.__codeNavTestLastDefUri;
			const svc = editor?._codeEditorService;
			if (!editor || !uri || !w.monaco || !svc?.openCodeEditor)
				return "missing";
			void svc.openCodeEditor(
				{ resource: w.monaco.Uri.parse(uri) },
				editor,
				false,
			);
			return uri;
		});
		expect(opened).toContain("file://");
		expect(opened).toContain("src/utils.ts");

		// registerEditorOpener → NavRouter.navigate → reducer swapped the main
		// pane to the definition file, src/utils.ts.
		await expect(
			page.getByTestId("inline-editor").locator(".shell-viewer__title"),
		).toHaveText("src/utils.ts", { timeout: 15_000 });
	});

	test("Peek/multi-def: provisions a real preview model, no peek crash, jump-to-best (spec §7)", async () => {
		// parseConfig has TWO ranked definitions (src/utils.ts + src/utils2.ts), so
		// this exercises the multi-result path: gotoLocation:"goto" jumps (no peek),
		// and the ModelProvisioner materializes a resolvable file:// preview model
		// with the real file's content (the fix for "Model not found").
		await ensureReviewOverlayOpen(page);

		// Park the main pane on src/index.ts (the caller).
		const setupOk = await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { workspaceId: string; worktreeId: string };
				}
			).__codeNavTestRef;
			const router = (
				window as unknown as {
					__codeNavTestRouter?: {
						navigate(t: {
							source: string;
							workspaceId: string;
							worktreeId: string;
							file: string;
							line: number;
						}): Promise<void>;
					};
				}
			).__codeNavTestRouter;
			if (!ref || !router) return false;
			await router.navigate({
				source: "palette",
				workspaceId: ref.workspaceId,
				worktreeId: ref.worktreeId,
				file: "src/index.ts",
				line: 1,
			});
			return true;
		});
		expect(setupOk).toBe(true);
		await expect(page.getByTestId("inline-editor")).toBeVisible({
			timeout: 10_000,
		});

		// The symbol genuinely has multiple ranked definitions.
		const defCount = await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { workspaceId: string; worktreeId: string };
				}
			).__codeNavTestRef;
			const api = (
				window as unknown as {
					ai14all?: {
						codeNav?: { findDefinitions(a: unknown): Promise<unknown[]> };
					};
				}
			).ai14all?.codeNav;
			if (!ref || !api) return 0;
			const defs = await api.findDefinitions({
				workspaceId: ref.workspaceId,
				worktreeId: ref.worktreeId,
				name: "parseConfig",
			});
			return defs.length;
		});
		expect(defCount).toBeGreaterThanOrEqual(2);

		// Watch for the peek "Model not found" error while we drive the provider.
		await page.evaluate(() => {
			(window as unknown as { __mnf?: boolean }).__mnf = false;
			window.addEventListener(
				"error",
				(e) => {
					if (
						String((e as ErrorEvent).error?.message).includes("Model not found")
					)
						(window as unknown as { __mnf?: boolean }).__mnf = true;
				},
				true,
			);
		});

		// Drive the real Go-to-Definition command on parseConfig (line 6). This
		// runs our DefinitionProvider, which provisions file:// preview models and
		// records the top target on __codeNavTestLastDefUri.
		await page.evaluate(() => {
			const editor = (
				window as unknown as {
					__codeNavTestInlineEditor?: {
						setPosition(p: { lineNumber: number; column: number }): void;
						trigger(s: string, h: string, p: unknown): void;
					};
				}
			).__codeNavTestInlineEditor;
			editor?.setPosition({ lineNumber: 6, column: 12 });
			editor?.trigger("menu", "editor.action.revealDefinition", {});
		});

		// The provider ran and produced a file:// target.
		await expect
			.poll(
				() =>
					page.evaluate(
						() =>
							(window as unknown as { __codeNavTestLastDefUri?: string })
								.__codeNavTestLastDefUri ?? null,
					),
				{ timeout: 10_000 },
			)
			.not.toBeNull();
		const seam = await page.evaluate(
			() =>
				(window as unknown as { __codeNavTestLastDefUri?: string })
					.__codeNavTestLastDefUri ?? "",
		);
		expect(seam.startsWith("file://")).toBe(true);

		// The ModelProvisioner created a resolvable model with the real file text
		// (this is what lets Peek render a preview instead of "Model not found").
		const provisioned = await page.evaluate(() => {
			const monaco = (
				window as unknown as {
					monaco?: {
						editor: {
							getModels(): {
								uri: { scheme: string; toString(): string };
								getValue(): string;
							}[];
						};
					};
				}
			).monaco;
			const models = monaco?.editor.getModels() ?? [];
			const m = models.find(
				(x) =>
					x.uri.scheme === "file" &&
					x.uri.toString().includes("utils") &&
					x.getValue().includes("function parseConfig"),
			);
			return Boolean(m);
		});
		expect(provisioned).toBe(true);

		// No multi-result peek widget opened (gotoLocation:"goto" jumps), and no
		// "Model not found" surfaced.
		expect(await page.locator(".monaco-editor .peekview-widget").count()).toBe(
			0,
		);
		expect(
			await page.evaluate(
				() => (window as unknown as { __mnf?: boolean }).__mnf ?? false,
			),
		).toBe(false);

		// Selecting that target opens it in our viewer via NavRouter (the open
		// step Monaco takes on jump/peek-select). Drive it through the editor's
		// real ICodeEditorService, exactly as §419 does.
		await page.evaluate(() => {
			const w = window as unknown as {
				__codeNavTestInlineEditor?: {
					_codeEditorService?: {
						openCodeEditor: (i: unknown, s: unknown, b: unknown) => unknown;
					};
				};
				__codeNavTestLastDefUri?: string;
				monaco?: { Uri: { parse(s: string): unknown } };
			};
			const editor = w.__codeNavTestInlineEditor;
			const uri = w.__codeNavTestLastDefUri;
			const svc = editor?._codeEditorService;
			if (editor && uri && w.monaco && svc?.openCodeEditor)
				void svc.openCodeEditor(
					{ resource: w.monaco.Uri.parse(uri) },
					editor,
					false,
				);
		});
		await expect(
			page.getByTestId("inline-editor").locator(".shell-viewer__title"),
		).toHaveText("src/utils.ts", { timeout: 15_000 });
	});

	test("Peek Definition (⌥F12) renders a real preview and selecting an entry navigates (spec §7)", async () => {
		await ensureReviewOverlayOpen(page);
		// Close any open Cmd+T palette / overlay so the editor can take focus
		// (an open modal steals focus and the peek action becomes a no-op).
		await page.keyboard.press("Escape");
		// Park the main pane back on src/index.ts (the caller).
		await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { workspaceId: string; worktreeId: string };
				}
			).__codeNavTestRef;
			const router = (
				window as unknown as {
					__codeNavTestRouter?: {
						navigate(t: {
							source: string;
							workspaceId: string;
							worktreeId: string;
							file: string;
							line: number;
						}): Promise<void>;
					};
				}
			).__codeNavTestRouter;
			if (ref && router)
				await router.navigate({
					source: "palette",
					workspaceId: ref.workspaceId,
					worktreeId: ref.worktreeId,
					file: "src/index.ts",
					line: 1,
				});
		});
		await expect(page.getByTestId("inline-editor")).toBeVisible({
			timeout: 10_000,
		});

		// Drive the real Peek Definition command on parseConfig (line 6). With our
		// ModelProvisioner, Monaco's peek can now materialize the target models and
		// render previews (previously it threw "Model not found"). The action
		// resolves its definition asynchronously and the widget mounts a beat
		// later; on a slow run the first trigger can land before the editor has
		// settled and become a no-op. Re-drive it until the widget appears — the
		// content assertions below still require the real preview to render.
		const peek = page.locator(".monaco-editor .peekview-widget");
		await expect(async () => {
			await page.evaluate(async () => {
				const editor = (
					window as unknown as {
						__codeNavTestInlineEditor?: {
							focus?(): void;
							setPosition(p: { lineNumber: number; column: number }): void;
							getAction(
								id: string,
							): { run(): Promise<void> } | null | undefined;
							trigger(s: string, h: string, p: unknown): void;
						};
					}
				).__codeNavTestInlineEditor;
				if (!editor) return;
				editor.focus?.();
				editor.setPosition({ lineNumber: 6, column: 12 });
				const action = editor.getAction("editor.action.peekDefinition");
				try {
					if (action) await action.run();
					else editor.trigger("keyboard", "editor.action.peekDefinition", {});
				} catch {
					/* render is asserted on the DOM below */
				}
			});
			await expect(peek).toBeVisible({ timeout: 2_000 });
		}).toPass({ timeout: 20_000 });

		// The peek widget lists the real definition sites. Do NOT assert on
		// whatever Monaco auto-selects: the fixture deliberately seeds parseConfig
		// in BOTH src/utils.ts and src/utils2.ts, and the caller's import line is
		// a third result, so "Definitions (3)" is expected and which one the peek
		// pre-selects — hence what its preview pane shows — follows provider
		// ranking rather than anything this test controls. Auto-selecting the
		// import site left the preview showing src/index.ts and made the old
		// content assertion fail on roughly two runs in three.
		//
		// Select the src/utils.ts entry explicitly instead, then assert the
		// preview. That is what "renders a real preview" means here, and it holds
		// regardless of ranking. The tree's top level is file groups; ArrowRight
		// expands the selected group so its leaf (the source line) renders.
		const utilsGroup = peek
			.locator(".monaco-list-row")
			.filter({ hasText: /^utils\.ts/ })
			.first();
		await expect(utilsGroup).toBeVisible({ timeout: 10_000 });
		await utilsGroup.click();
		await page.keyboard.press("ArrowRight");

		const defRow = peek
			.locator(".monaco-list-row")
			.filter({ hasText: "export function parseConfig" })
			.first();
		await expect(defRow).toBeVisible({ timeout: 10_000 });

		// Single-click previews the entry: the peek's preview editor loads the
		// real definition file, so the definition text must now be on screen.
		await defRow.click();
		await expect(peek).toContainText("function parseConfig", {
			timeout: 10_000,
		});

		// Double-click OPENS the entry (single click / Enter only preview it),
		// routing through ICodeEditorService → our file:// opener → NavRouter, so
		// the main viewer switches files.
		await defRow.dblclick();
		await expect(
			page.getByTestId("inline-editor").locator(".shell-viewer__title"),
		).toHaveText(/utils/, { timeout: 15_000 });

		// Leave the editor without an open peek for the next test.
		await page.keyboard.press("Escape");
	});

	test("Go to Definition on a method call resolves Cli.parse via bare name + receiver (Phase 1 F1)", async () => {
		await ensureReviewOverlayOpen(page);
		const defs = await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { workspaceId: string; worktreeId: string };
				}
			).__codeNavTestRef;
			const api = (
				window as unknown as {
					ai14all?: {
						codeNav?: {
							findDefinitions(
								a: unknown,
							): Promise<Array<{ qualified_name: string; file: string }>>;
						};
					};
				}
			).ai14all?.codeNav;
			if (!ref || !api) return [];
			return api.findDefinitions({
				workspaceId: ref.workspaceId,
				worktreeId: ref.worktreeId,
				name: "parse",
				callerFile: "src/index.ts",
				receiver: "Cli",
			});
		});
		expect(defs.map((d) => `${d.file}::${d.qualified_name}`)).toEqual([
			"src/cli.ts::Cli.parse",
		]);
	});

	test("Find References (peek) on parseConfig lists the call site in src/index.ts (Phase 1 F5)", async () => {
		await ensureReviewOverlayOpen(page);
		await page.keyboard.press("Escape");
		// Park the main pane on the DEFINITION file so references are requested
		// from the declaration side.
		await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { workspaceId: string; worktreeId: string };
				}
			).__codeNavTestRef;
			const router = (
				window as unknown as {
					__codeNavTestRouter?: { navigate(t: unknown): Promise<void> };
				}
			).__codeNavTestRouter;
			if (ref && router)
				await router.navigate({
					source: "palette",
					workspaceId: ref.workspaceId,
					worktreeId: ref.worktreeId,
					file: "src/utils.ts",
					line: 1,
				});
		});
		await expect(page.getByTestId("inline-editor")).toBeVisible({
			timeout: 10_000,
		});
		await page.waitForFunction(
			() =>
				Boolean(
					(
						window as unknown as {
							__codeNavTestInlineEditor?: {
								getModel(): { getValue(): string } | null;
							};
						}
					).__codeNavTestInlineEditor
						?.getModel()
						?.getValue()
						.includes("export function parseConfig(input)"),
				),
			{ timeout: 10_000 },
		);

		// Peek References always opens the widget (unlike Go to References, which
		// jumps on a single result). Re-drive until it mounts, as the peek
		// definition test does.
		const peek = page.locator(".monaco-editor .peekview-widget");
		await expect(async () => {
			await page.evaluate(async () => {
				const editor = (
					window as unknown as {
						__codeNavTestInlineEditor?: {
							focus?(): void;
							setPosition(p: { lineNumber: number; column: number }): void;
							getAction(
								id: string,
							): { run(): Promise<void> } | null | undefined;
							trigger(s: string, h: string, p: unknown): void;
						};
					}
				).__codeNavTestInlineEditor;
				if (!editor) return;
				editor.focus?.();
				// Inside `parseConfig` in `export function parseConfig(`.
				editor.setPosition({ lineNumber: 1, column: 18 });
				const action =
					editor.getAction("editor.action.referenceSearch.trigger") ??
					editor.getAction("editor.action.goToReferences");
				try {
					if (action) await action.run();
					else
						editor.trigger(
							"keyboard",
							"editor.action.referenceSearch.trigger",
							{},
						);
				} catch {
					/* asserted on the DOM below */
				}
			});
			await expect(peek).toBeVisible({ timeout: 2_000 });
		}).toPass({ timeout: 20_000 });

		// The caller file group lists the call site with the real source text:
		// the ModelProvisioner created a file:// model for src/index.ts.
		const indexGroup = peek
			.locator(".monaco-list-row")
			.filter({ hasText: /^index\.ts/ })
			.first();
		await expect(indexGroup).toBeVisible({ timeout: 10_000 });
		await indexGroup.click();
		await page.keyboard.press("ArrowRight");
		const siteRow = peek
			.locator(".monaco-list-row")
			.filter({ hasText: 'return parseConfig("{}")' })
			.first();
		await expect(siteRow).toBeVisible({ timeout: 10_000 });

		// Double-click opens the reference through ICodeEditorService → our
		// file:// opener → NavRouter, switching the main viewer to the caller.
		await siteRow.dblclick();
		await expect(
			page.getByTestId("inline-editor").locator(".shell-viewer__title"),
		).toHaveText("src/index.ts", { timeout: 15_000 });
		await page.keyboard.press("Escape");
	});

	test("diff-link click on `src/utils.ts:1` drives DocumentLinkProvider → registerLinkOpener → reducer (spec §421)", async () => {
		// Move from files mode (left at src/index.ts by the prior test) into
		// changes mode and open the same file's diff. The DiffViewer mounts a
		// modified-side editor whose content carries the seeded `utils.ts:1`
		// comment on line 1; openLink at that position exercises the same
		// chain a real cmd+click on the rendered link would.
		await ensureReviewOverlayOpen(page);
		// Drive reducer state to changes-mode on src/index.ts. This is the
		// same dispatch the chip-bar dirty chip + file row would issue. The
		// finding's actual concern (Monaco provider chain) is exercised by
		// the openLink assertion below.
		const switchedToDiff = await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { worktreeId: string };
				}
			).__codeNavTestRef;
			const dispatch = (
				window as unknown as {
					__codeNavTestDispatch?: (a: unknown) => void;
				}
			).__codeNavTestDispatch;
			if (!ref || !dispatch) return false;
			dispatch({
				type: "session/selectChangedFile",
				worktreeId: ref.worktreeId,
				relativePath: "src/index.ts",
			});
			return true;
		});
		expect(switchedToDiff).toBe(true);

		// Wait for the modified-side diff editor's model to carry our seeded
		// content (the `helper at src/utils.ts:1` comment uniquely identifies
		// the modified pane vs. the original which has `hello = "world"`).
		await page.waitForFunction(
			() => {
				const editor = (
					window as unknown as {
						__codeNavTestDiffModifiedEditor?: {
							getModel(): { getValue(): string } | null;
						};
					}
				).__codeNavTestDiffModifiedEditor;
				return Boolean(
					editor?.getModel()?.getValue().includes("helper at src/utils.ts:1"),
				);
			},
			{ timeout: 10_000 },
		);

		// The DocumentLinkProvider resolves links asynchronously (it lists the
		// worktree files over IPC). Give it a beat to turn the `src/utils.ts:1`
		// token into a cortex:// link before invoking openLink at that position.
		await page.waitForTimeout(1500);

		const ranLink = await page.evaluate(async () => {
			const editor = (
				window as unknown as {
					__codeNavTestDiffModifiedEditor?: {
						focus(): void;
						setPosition(p: { lineNumber: number; column: number }): void;
						getAction(id: string): { run(): Promise<unknown> } | null;
					};
				}
			).__codeNavTestDiffModifiedEditor;
			if (!editor) return "no-editor";
			editor.focus();
			// The link spans the `src/utils.ts:1` token in the line 1 comment.
			editor.setPosition({ lineNumber: 1, column: 20 });
			const action = editor.getAction("editor.action.openLink");
			if (!action) return "no-action";
			await action.run();
			return "ok";
		});
		expect(ranLink).toBe("ok");

		// registerLinkOpener → NavRouter.navigate → reducer flips back to files
		// mode on src/utils.ts. The main pane swaps to that file.
		await expect(
			page.getByTestId("inline-editor").locator(".shell-viewer__title"),
		).toHaveText("src/utils.ts", { timeout: 15_000 });
	});
	test("an external cortex reindex (same fingerprint, newer indexedAt) reaches the Symbols palette without an app spawn (Phase 1 F2/F3)", async () => {
		await ensureReviewOverlayOpen(page);
		// Simulate `ai-cortex rehydrate` run by an agent over MCP: rewrite the
		// store under the SAME HEAD fingerprint with a new symbol and a later
		// indexedAt. The app's store watcher must ingest it (freshness is keyed on
		// indexedAt, not fingerprint) with no CLI involved.
		seedCortexStore({
			functions: [
				{
					qualified_name: "freshlyAdded",
					file: "src/utils.ts",
					line: 4,
					col: 1,
					end_line: 6,
					end_col: 1,
					exported: 1,
				},
			],
			indexedAt: "2026-06-05T00:00:00Z",
			dirtyAtIndex: "1",
		});
		await expect
			.poll(
				() =>
					page.evaluate(async () => {
						const ref = (
							window as unknown as {
								__codeNavTestRef?: { workspaceId: string; worktreeId: string };
							}
						).__codeNavTestRef;
						const api = (
							window as unknown as {
								ai14all?: {
									codeNav?: {
										searchSymbols(
											a: unknown,
										): Promise<Array<{ qualified_name: string }>>;
									};
								};
							}
						).ai14all?.codeNav;
						if (!ref || !api) return [];
						const rows = await api.searchSymbols({
							workspaceId: ref.workspaceId,
							worktreeId: ref.worktreeId,
							query: "freshly",
							limit: 10,
						});
						return rows.map((r) => r.qualified_name);
					}),
				{ timeout: 15_000 },
			)
			.toContain("freshlyAdded");
		const status = await page.evaluate(async () => {
			const ref = (
				window as unknown as {
					__codeNavTestRef?: { workspaceId: string; worktreeId: string };
				}
			).__codeNavTestRef;
			const api = (
				window as unknown as {
					ai14all?: {
						codeNav?: {
							getWorktreeStatus(a: unknown): Promise<{ dirtyAtIndex: boolean }>;
						};
					};
				}
			).ai14all?.codeNav;
			if (!ref || !api) return null;
			return api.getWorktreeStatus({
				workspaceId: ref.workspaceId,
				worktreeId: ref.worktreeId,
			});
		});
		expect(status?.dirtyAtIndex).toBe(true);
	});
});
