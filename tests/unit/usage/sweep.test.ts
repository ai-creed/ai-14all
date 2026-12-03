import {
	mkdirSync,
	mkdtempSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	createSweepState,
	loadPersistedState,
	recoverCodexLimits,
	sweepFiles,
} from "../../../services/usage/sweep.js";
import { saveState } from "../../../services/usage/ledger-store.js";
import { claudeDriver } from "../../../services/usage/providers/claude.js";
import type { TelemetryDriver } from "../../../services/usage/providers/types.js";

function claudeLine(outputTokens: number): string {
	return (
		JSON.stringify({
			type: "assistant",
			timestamp: "2026-05-01T00:00:00.000Z",
			cwd: "/Users/me/Dev/app",
			sessionId: "s1",
			message: { model: "m", usage: { output_tokens: outputTokens } },
		}) + "\n"
	);
}

const sumBillable = (state: ReturnType<typeof createSweepState>): number => {
	let n = 0;
	for (const buckets of state.ledger.days.values())
		for (const t of buckets.values()) n += t.billable;
	return n;
};

describe("sweepFiles sealed-truncation full rebuild", () => {
	it("rebuilds to the correct non-double-counted total after a sealed-file truncation", async () => {
		const root = mkdtempSync(join(tmpdir(), "sweep-sealed-"));
		const proj = join(root, "-Users-me-Dev-app");
		mkdirSync(proj);
		const file = join(proj, "s1.jsonl");
		writeFileSync(file, claudeLine(10) + claudeLine(10)); // 20 billable

		// Stub driver: roots() IS our temp dir, parsing reuses claude — electron-free and
		// independent of claude's real ~/.claude path.
		const driver: TelemetryDriver = {
			id: "claude",
			capabilities: claudeDriver.capabilities,
			roots: () => [root],
			keep: claudeDriver.keep,
			seedCtx: claudeDriver.seedCtx,
			parseLine: claudeDriver.parseLine,
		};

		const state = createSweepState();
		const first = await sweepFiles(state, [driver], "ignored-home", 0, 8);
		expect(first.rebuilt).toBe(false);
		expect(sumBillable(state)).toBe(20);

		// Seal the file: drop its contribution detail (mirrors the worker's seal pass).
		const entry = state.offsets.get(file)!;
		expect(entry.contribution).toBeDefined();
		delete entry.contribution;

		// Truncate + rewrite shorter; bump mtime so changed() detects it.
		truncateSync(file, 0);
		writeFileSync(file, claudeLine(4)); // 4 billable
		const future = Date.now() + 10_000;
		utimesSync(file, future / 1000, future / 1000);

		const second = await sweepFiles(state, [driver], "ignored-home", 0, 8);
		expect(second.rebuilt).toBe(true); // the full rebuild RAN
		expect(sumBillable(state)).toBe(4); // re-read from byte 0 — not 24 (double), not 20 (stale)
	});
});

describe("loadPersistedState single atomic state file", () => {
	// state file == the single combined ledger+offsets file the worker now persists.
	function setup(): {
		proj: string;
		statePath: string;
		driver: TelemetryDriver;
	} {
		const root = mkdtempSync(join(tmpdir(), "sweep-persist-"));
		const proj = join(root, "-Users-me-Dev-app");
		mkdirSync(proj);
		const driver: TelemetryDriver = {
			id: "claude",
			capabilities: claudeDriver.capabilities,
			roots: () => [root],
			keep: claudeDriver.keep,
			seedCtx: claudeDriver.seedCtx,
			parseLine: claudeDriver.parseLine,
		};
		return { proj, statePath: join(root, "usage-ledger.json"), driver };
	}

	it("crash between ledger and offset writes does NOT double-count", async () => {
		const { proj, statePath, driver } = setup();
		writeFileSync(join(proj, "a.jsonl"), claudeLine(10)); // file A: 10 billable

		// Sweep A, then commit the fully-persisted state (ledger=10 + offsets listing A).
		const s1 = createSweepState();
		await sweepFiles(s1, [driver], "ignored-home", 0, 8);
		expect(sumBillable(s1)).toBe(10);
		saveState(statePath, s1.ledger, s1.offsets, null); // the last fully-committed state

		// A NEW file B lands on disk, but the next persist never runs (crash before persist).
		writeFileSync(join(proj, "b.jsonl"), claudeLine(7)); // file B: 7 billable

		// Restart: the loaded state is the consistent committed pair → ledger is exactly 10.
		const s2 = loadPersistedState(statePath);
		expect(sumBillable(s2)).toBe(10);

		// Next sweep ingests B exactly once → 17, NOT 24 (a stale-offset re-read of B
		// onto an already-counted ledger). This is THE regression for spec §4.3.
		await sweepFiles(s2, [driver], "ignored-home", 0, 8);
		expect(sumBillable(s2)).toBe(17);
	});

	it("missing state file → rebuild", () => {
		const { statePath } = setup();
		const s = loadPersistedState(statePath); // never written
		expect(sumBillable(s)).toBe(0);
		expect(s.offsets.size).toBe(0);
	});

	it("corrupt state file → rebuild", () => {
		const { statePath } = setup();
		writeFileSync(statePath, "{ not json", "utf8");
		const s = loadPersistedState(statePath);
		expect(sumBillable(s)).toBe(0);
		expect(s.offsets.size).toBe(0);
	});

	it("valid committed state → resumes without re-read", async () => {
		const { proj, statePath, driver } = setup();
		writeFileSync(join(proj, "a.jsonl"), claudeLine(10)); // 10 billable

		const s1 = createSweepState();
		await sweepFiles(s1, [driver], "ignored-home", 0, 8);
		expect(sumBillable(s1)).toBe(10);
		saveState(statePath, s1.ledger, s1.offsets, null);

		const s2 = loadPersistedState(statePath);
		expect(sumBillable(s2)).toBe(10);

		// No new bytes → still 10 (resumed from the saved offset, not re-read from byte 0).
		await sweepFiles(s2, [driver], "ignored-home", 0, 8);
		expect(sumBillable(s2)).toBe(10);
	});

	it("old two-file format (ledger JSON without offsets field) → rebuild", () => {
		const { statePath } = setup();
		// A legacy ledger-only file: valid version 2 + one day/bucket, but NO offsets key.
		const payload = {
			version: 2,
			days: {
				"100000": { k: { input: 0, output: 10, billable: 10, raw: 100 } },
			},
		};
		writeFileSync(statePath, JSON.stringify(payload), "utf8");
		const s = loadPersistedState(statePath);
		expect(sumBillable(s)).toBe(0);
	});

	it("restores persisted codexLimits so the Codex gauge survives a restart", () => {
		const { statePath } = setup();
		const limits = {
			capturedAtMs: 1_700_000_000_000,
			planType: "pro",
			primary: {
				usedPercent: 72,
				windowMinutes: 300,
				resetsAtMs: 1_700_000_018_000,
			},
			secondary: {
				usedPercent: 11,
				windowMinutes: 10_080,
				resetsAtMs: 1_700_000_604_000,
			},
		};
		saveState(statePath, createSweepState().ledger, new Map(), limits);
		expect(loadPersistedState(statePath).codexLimits).toEqual(limits);
	});

	it("recoverCodexLimits reads the latest codex rate-limit straight from the logs (offset-independent, latest wins)", () => {
		const home = mkdtempSync(join(tmpdir(), "codex-home-"));
		const dir = join(home, ".codex", "sessions", "2026", "06", "29");
		mkdirSync(dir, { recursive: true });
		const line = (pct: number, ts: string): string =>
			JSON.stringify({
				timestamp: ts,
				type: "event_msg",
				payload: {
					type: "token_count",
					info: {},
					rate_limits: {
						primary: {
							used_percent: pct,
							window_minutes: 300,
							resets_at: 1_782_739_536,
						},
						secondary: {
							used_percent: 11,
							window_minutes: 10_080,
							resets_at: 1_783_302_935,
						},
						plan_type: "plus",
					},
				},
			});
		// two rate-limit lines; the one with the LATER timestamp must win
		writeFileSync(
			join(dir, "roll.jsonl"),
			`${line(1, "2026-06-29T08:00:00.000Z")}\n${line(72, "2026-06-29T09:00:00.000Z")}\n`,
		);
		const rl = recoverCodexLimits(home);
		expect(rl?.primary?.usedPercent).toBe(72);
		expect(rl?.secondary?.usedPercent).toBe(11);
		expect(rl?.planType).toBe("plus");
		// resets_at (seconds) is converted to ms
		expect(rl?.primary?.resetsAtMs).toBe(1_782_739_536_000);
	});

	it("recoverCodexLimits keeps the highest same-window reading across concurrent sessions and ignores window-less snapshots", () => {
		const home = mkdtempSync(join(tmpdir(), "codex-home-"));
		const dir = join(home, ".codex", "sessions", "2026", "12", "03");
		mkdirSync(dir, { recursive: true });
		const line = (
			ts: string,
			p: number,
			pReset: number,
			s: number,
			sReset: number,
		): string =>
			JSON.stringify({
				timestamp: ts,
				type: "event_msg",
				payload: {
					type: "token_count",
					rate_limits: {
						limit_id: "codex",
						primary: {
							used_percent: p,
							window_minutes: 300,
							resets_at: pReset,
						},
						secondary: {
							used_percent: s,
							window_minutes: 10_080,
							resets_at: sReset,
						},
						plan_type: "plus",
					},
				},
			});
		const premium = JSON.stringify({
			timestamp: "2026-12-03T08:55:25.861Z",
			type: "event_msg",
			payload: {
				type: "token_count",
				rate_limits: {
					limit_id: "premium",
					primary: null,
					secondary: null,
					plan_type: "plus",
				},
			},
		});
		// Session A reads 100/16; session B one second later reads a lagging
		// 98/15 with a few seconds of resets_at jitter (same windows), then a
		// window-less "premium" snapshot.
		writeFileSync(
			join(dir, "a.jsonl"),
			`${line("2026-12-03T08:44:19.562Z", 100, 1_796_302_887, 16, 1_796_889_687)}\n`,
		);
		writeFileSync(
			join(dir, "b.jsonl"),
			`${line("2026-12-03T08:44:20.295Z", 98, 1_796_302_888, 15, 1_796_889_688)}\n${premium}\n`,
		);
		const rl = recoverCodexLimits(home);
		expect(rl?.primary?.usedPercent).toBe(100);
		expect(rl?.secondary?.usedPercent).toBe(16);
	});

	it("recoverCodexLimits reads every session active in the 5h window, not just the 3 newest files", () => {
		const home = mkdtempSync(join(tmpdir(), "codex-home-"));
		const dir = join(home, ".codex", "sessions", "2026", "12", "03");
		mkdirSync(dir, { recursive: true });
		const line = (p: number): string =>
			JSON.stringify({
				timestamp: "2026-12-03T08:44:00.000Z",
				type: "event_msg",
				payload: {
					type: "token_count",
					rate_limits: {
						primary: {
							used_percent: p,
							window_minutes: 300,
							resets_at: 1_796_302_887,
						},
						secondary: null,
						plan_type: "plus",
					},
				},
			});
		const nowSec = 1_796_300_000;
		// Five sessions written within the last hour; the highest reading sits in
		// the OLDEST-modified one (4th/5th by mtime).
		[97, 98, 96, 100, 95].forEach((pct, i) => {
			const path = join(dir, `s${i}.jsonl`);
			writeFileSync(path, `${line(pct)}\n`);
			const mtime = pct === 100 ? nowSec - 3000 : nowSec - i * 60;
			utimesSync(path, mtime, mtime);
		});
		expect(recoverCodexLimits(home)?.primary?.usedPercent).toBe(100);
	});
});

// Coverage for the crash-recovery design (diagnosis §3.2/§3.3): what a sweep
// failure must leave behind, and what a replacement worker must restore.
describe("sweep failure recovery", () => {
	// Stub drivers rooted at the temp dir, following this file's convention:
	// claude's parsing, none of its real ~/.claude path resolution.
	const cleanDriver = (root: string): TelemetryDriver => ({
		id: "claude",
		capabilities: claudeDriver.capabilities,
		roots: () => [root],
		keep: claudeDriver.keep,
		seedCtx: claudeDriver.seedCtx,
		parseLine: claudeDriver.parseLine,
	});

	// …and one that blows up on a specific line, so a sweep fails
	// deterministically at a known file — the shape of any mid-file failure.
	const explodingOn = (root: string, marker: string): TelemetryDriver => ({
		...cleanDriver(root),
		parseLine: (line, ctx) => {
			if (line.includes(marker)) throw new Error("mid-file parse failure");
			return claudeDriver.parseLine!(line, ctx);
		},
	});

	const seed = (): { root: string; good: string; bad: string } => {
		const root = mkdtempSync(join(tmpdir(), "sweep-recover-"));
		const proj = join(root, "-Users-me-Dev-app");
		mkdirSync(proj);
		const good = join(proj, "a-good.jsonl");
		const bad = join(proj, "b-bad.jsonl");
		writeFileSync(good, claudeLine(10));
		writeFileSync(
			bad,
			claudeLine(5) +
				JSON.stringify({
					type: "assistant",
					timestamp: "2026-05-01T00:00:00.000Z",
					cwd: "/Users/me/Dev/app",
					sessionId: "POISON",
					message: { model: "m", usage: { output_tokens: 7 } },
				}) +
				"\n",
		);
		return { root, good, bad };
	};

	it("rejects with the failing file named, so the caller can quarantine it", async () => {
		const { root, bad } = seed();
		const state = createSweepState();
		await expect(
			sweepFiles(state, [explodingOn(root, "POISON")], root, 0, 8),
		).rejects.toMatchObject({ name: "SweepFileError", file: bad });
	});

	it("after a contained failure the state still matches the last persisted state, and repeats stay stable", async () => {
		const { root } = seed();
		const statePath = join(root, "usage-ledger.json");

		// A clean first pass over the good file only, then persist — the
		// "last atomic persisted state" the worker falls back to.
		const first = createSweepState();
		await sweepFiles(first, [cleanDriver(root)], root, 0, 8, undefined, (f) =>
			f.includes("b-bad"),
		);
		saveState(statePath, first.ledger, first.offsets, first.codexLimits);
		const persistedTotal = sumBillable(first);
		expect(persistedTotal).toBe(10);

		// Now the worker's recover loop: sweep -> fail -> reload from persisted.
		let state = loadPersistedState(statePath);
		for (let i = 0; i < 3; i++) {
			await expect(
				sweepFiles(state, [explodingOn(root, "POISON")], root, 0, 8),
			).rejects.toThrow();
			state = loadPersistedState(statePath);
			// Every retry lands back on exactly the persisted total — never a
			// compounding re-ingest of the same bytes.
			expect(sumBillable(state)).toBe(persistedTotal);
		}
	});

	it("a quarantined file is skipped, and the rest of the sweep still completes", async () => {
		const { root, bad } = seed();
		const state = createSweepState();
		// Same poison driver, but the caller has quarantined the offending file.
		await expect(
			sweepFiles(
				state,
				[explodingOn(root, "POISON")],
				root,
				0,
				8,
				undefined,
				(f) => f === bad,
			),
		).resolves.toEqual({ rebuilt: false });
		// The good file's data is still collected; only the poison file is missing.
		expect(sumBillable(state)).toBe(10);
	});

	it("a replacement worker restores the ledger but resets run-scoped state", async () => {
		const { root } = seed();
		const statePath = join(root, "usage-ledger.json");
		const before = createSweepState();
		await sweepFiles(before, [cleanDriver(root)], root, 0, 8, undefined, (f) =>
			f.includes("b-bad"),
		);
		expect(before.session.since.size).toBeGreaterThan(0);
		expect(before.providersWithData.has("claude")).toBe(true);
		saveState(statePath, before.ledger, before.offsets, before.codexLimits);

		// What a re-forked worker sees (diagnosis §3.3): the ledger total carries
		// over exactly, while `session` and `providersWithData` — both "this run"
		// by the shared contract (shared/models/usage.ts) — start empty rather
		// than being reconstructed, which is what would double-count.
		const after = loadPersistedState(statePath);
		expect(sumBillable(after)).toBe(sumBillable(before));
		expect(after.session.since.size).toBe(0);
		expect(after.session.hourly.size).toBe(0);
		expect(after.providersWithData.size).toBe(0);
	});
});

// The per-file success signal the quarantine counter depends on. Asserted
// against the REAL sweepFiles rather than a stub, because the ordering
// guarantee ("files before the failure reported done, files after did not")
// comes from sweepFiles' own batching, not from the runner.
describe("sweepFiles per-file completion reporting", () => {
	it("reports every file processed before the failure, and none after", async () => {
		const root = mkdtempSync(join(tmpdir(), "sweep-filedone-"));
		const proj = join(root, "-Users-me-Dev-app");
		mkdirSync(proj);
		// Sorted enumeration: a-good, b-bad, c-after.
		writeFileSync(join(proj, "a-good.jsonl"), claudeLine(10));
		writeFileSync(
			join(proj, "b-bad.jsonl"),
			JSON.stringify({
				type: "assistant",
				timestamp: "2026-05-01T00:00:00.000Z",
				cwd: "/Users/me/Dev/app",
				sessionId: "POISON",
				message: { model: "m", usage: { output_tokens: 5 } },
			}) + "\n",
		);
		writeFileSync(join(proj, "c-after.jsonl"), claudeLine(3));

		const driver: TelemetryDriver = {
			id: "claude",
			capabilities: claudeDriver.capabilities,
			roots: () => [root],
			keep: claudeDriver.keep,
			seedCtx: claudeDriver.seedCtx,
			parseLine: (line, ctx) => {
				if (line.includes('"POISON"')) throw new Error("mid-file failure");
				return claudeDriver.parseLine!(line, ctx);
			},
		};

		const done: string[] = [];
		const state = createSweepState();
		await expect(
			sweepFiles(
				state,
				[driver],
				"ignored-home",
				0,
				1,
				undefined,
				undefined,
				(f) => void done.push(f),
			),
		).rejects.toMatchObject({ name: "SweepFileError" });

		expect(done).toEqual([join(proj, "a-good.jsonl")]);
	});
});
