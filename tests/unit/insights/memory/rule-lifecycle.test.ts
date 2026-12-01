import { describe, expect, it } from "vitest";
import type {
	AppMemory,
	AppMemoryWindow,
} from "../../../../services/insights/memory/memory-payloads.js";
import { MEMORY_RULES } from "../../../../services/insights/memory/memory-rules.js";
import {
	createRuleEngine,
	type Transition,
} from "../../../../services/insights/memory/rule-engine.js";
import type { MemoryRule } from "../../../../services/insights/memory/rules.js";
import { resolveSampleTotals } from "../../../../services/insights/memory/totals.js";
import { createWindowAccumulator } from "../../../../services/insights/memory/trend-windows.js";
import {
	mirrorRecord,
	rendererPartFixture,
	sampleFixture,
} from "./fixtures.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;
const STEP = 30_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 1, 15, 40);
const RENDERER_PRIVATE = rendererPartFixture().privateBytes;
const HIT_EXTRA = 2 * MIN;
const CLEAR_MS = 45 * MIN;
const GAP_SHIFT = 5 * MIN;

type Kind = "hit" | "near" | "clear";

interface Knobs {
	mainPrivate?: number;
	mainHeap?: number;
	rendererHeap?: number;
	overrides?: Partial<AppMemory>;
}

function build(knobs: Knobs = {}): AppMemory {
	const base = sampleFixture();
	return sampleFixture({
		main: {
			...base.main,
			privateBytes: knobs.mainPrivate ?? base.main.privateBytes,
			heapUsed: knobs.mainHeap ?? base.main.heapUsed,
		},
		mainWindow: rendererPartFixture({
			heapUsedBytes: knobs.rendererHeap ?? 100_000_000,
		}),
		...knobs.overrides,
	});
}

function ramp(base: number, mbPerHour: number, awakeMs: number): number {
	return Math.round(base + (mbPerHour * MB * awakeMs) / HOUR);
}

function orphanSample(): AppMemory {
	return build({
		overrides: {
			mainMirrors: [
				mirrorRecord(),
				mirrorRecord({ sessionId: "term-9", live: false }),
			],
			expectedMainSessionIds: ["term-1", "term-9"],
		},
	});
}

const TYPICAL = { p25: 300 * MB, p75: 400 * MB, runs: 5 };
const TYPICAL_LIMIT = Math.floor(TYPICAL.p75 * MEMORY_RULES.typicalFactor);

interface Scenario {
	sample(kind: Kind, awakeMs: number): AppMemory;
	typical?: typeof TYPICAL;
}

interface Row extends Scenario {
	name: string;
	rule: MemoryRule;
	process: "main" | "renderer" | null;
	subject: string | null;
	severity: "critical" | "warning" | "notice";
	openMs: number;
	firstSeenMs: number;
	resolveMs: number;
	nearMs: number;
	gapBeforeMs: number | null;
}

const BASE_HEAP = 60_000_000;
const BASE_RENDERER_HEAP = 100_000_000;
const BASE_MAIN_PRIVATE = sampleFixture().main.privateBytes;
const TREND_OPEN_MS = MEMORY_RULES.minTrendWindows * MEMORY_RULES.windowAwakeMs;

const ROWS: Row[] = [
	{
		name: "orphan-terminal",
		rule: "orphan-terminal",
		process: "main",
		subject: "term-9",
		severity: "critical",
		openMs: 2 * STEP,
		firstSeenMs: 0,
		resolveMs: 0,
		nearMs: STEP,
		gapBeforeMs: null,
		sample: (kind) => (kind === "clear" ? build() : orphanSample()),
	},
	{
		name: "count-mismatch",
		rule: "count-mismatch",
		process: "main",
		subject: "main",
		severity: "warning",
		openMs: MEMORY_RULES.countMismatchMs,
		firstSeenMs: 0,
		resolveMs: MEMORY_RULES.resolveAfterMs,
		nearMs: MEMORY_RULES.countMismatchMs - STEP,
		gapBeforeMs: 10 * MIN,
		sample: (kind) =>
			kind === "clear"
				? build()
				: build({
						overrides: { expectedMainSessionIds: ["term-1", "term-2"] },
					}),
	},
	{
		name: "heap-trend main",
		rule: "heap-trend",
		process: "main",
		subject: null,
		severity: "warning",
		openMs: TREND_OPEN_MS,
		firstSeenMs: TREND_OPEN_MS,
		resolveMs: MEMORY_RULES.resolveAfterMs,
		nearMs: 4 * HOUR,
		gapBeforeMs: 10 * MIN,
		sample: (kind, awake) =>
			build({
				mainHeap: ramp(
					BASE_HEAP,
					kind === "hit" ? 10 : kind === "near" ? 1.5 : 0,
					awake,
				),
			}),
	},
	{
		name: "heap-trend renderer",
		rule: "heap-trend",
		process: "renderer",
		subject: null,
		severity: "warning",
		openMs: TREND_OPEN_MS,
		firstSeenMs: TREND_OPEN_MS,
		resolveMs: MEMORY_RULES.resolveAfterMs,
		nearMs: 4 * HOUR,
		gapBeforeMs: 10 * MIN,
		sample: (kind, awake) =>
			build({
				rendererHeap: ramp(
					BASE_RENDERER_HEAP,
					kind === "hit" ? 10 : kind === "near" ? 1.5 : 0,
					awake,
				),
			}),
	},
	{
		name: "unattributed-growth",
		rule: "unattributed-growth",
		process: null,
		subject: null,
		severity: "warning",
		openMs: TREND_OPEN_MS,
		firstSeenMs: TREND_OPEN_MS,
		resolveMs: MEMORY_RULES.resolveAfterMs,
		nearMs: 4 * HOUR,
		gapBeforeMs: 10 * MIN,
		sample: (kind, awake) =>
			build({
				mainPrivate: ramp(
					BASE_MAIN_PRIVATE,
					kind === "hit" ? 80 : kind === "near" ? 45 : 0,
					awake,
				),
			}),
	},
	{
		name: "above-typical",
		rule: "above-typical",
		process: null,
		subject: null,
		severity: "notice",
		openMs: MEMORY_RULES.aboveTypicalHoldMs,
		firstSeenMs: 0,
		resolveMs: MEMORY_RULES.resolveAfterMs,
		nearMs: 2 * HOUR,
		gapBeforeMs: 10 * MIN,
		typical: TYPICAL,
		sample: (kind) =>
			build({
				mainPrivate:
					(kind === "hit"
						? TYPICAL_LIMIT + 50 * MB
						: kind === "near"
							? TYPICAL_LIMIT
							: TYPICAL.p75) - RENDERER_PRIVATE,
			}),
	},
	{
		name: "absolute-ceiling",
		rule: "absolute-ceiling",
		process: null,
		subject: null,
		severity: "warning",
		openMs: MEMORY_RULES.ceilingHoldMs,
		firstSeenMs: 0,
		resolveMs: MEMORY_RULES.resolveAfterMs,
		nearMs: 2 * HOUR,
		gapBeforeMs: 10 * MIN,
		sample: (kind) =>
			build({
				mainPrivate:
					(kind === "hit"
						? MEMORY_RULES.ceilingBytes
						: kind === "near"
							? MEMORY_RULES.ceilingBytes - 1
							: GB) - RENDERER_PRIVATE,
			}),
	},
];

interface Phase {
	kind: Kind;
	ms: number;
	gapShiftMs?: number;
}

interface Run {
	timeline: Array<{ ts: number; out: Transition[] }>;
	phaseStartTs: number[];
	marks: Array<[string, number]>;
	transitions: Transition[];
}

function simulate(scenario: Scenario, phases: Phase[]): Run {
	const engine = createRuleEngine({ appRunId: "run-1" });
	const hitAcc = createWindowAccumulator("run-1", 0);
	const clearAcc = createWindowAccumulator("run-1", 0);
	const hitWindows: AppMemoryWindow[] = [];
	const clearWindows: AppMemoryWindow[] = [];
	const timeline: Run["timeline"] = [];
	const phaseStartTs: number[] = [];
	let index = 0;
	let shift = 0;

	for (const phase of phases) {
		const count = phase.ms / STEP + 1;
		for (let n = 0; n < count; n++, index++) {
			const gap = n === 0 && phase.gapShiftMs !== undefined;
			if (gap) shift += phase.gapShiftMs!;
			const ts = T0 + index * STEP + shift;
			const awakeMs = index * STEP;
			if (n === 0) phaseStartTs.push(ts);

			const feed = (
				acc: ReturnType<typeof createWindowAccumulator>,
				closed: AppMemoryWindow[],
				kind: Kind,
			) => {
				const sample = scenario.sample(kind, awakeMs);
				const totals = resolveSampleTotals(sample, new Map());
				closed.push(
					...acc.add({
						ts,
						awakeMs,
						gap,
						totals,
						rendererStale: sample.rendererStale,
					}),
				);
				return { sample, totals };
			};
			const hit = feed(
				hitAcc,
				hitWindows,
				phase.kind === "near" ? "near" : "hit",
			);
			const clear = feed(clearAcc, clearWindows, "clear");
			const clearing = phase.kind === "clear";
			const active = clearing ? clear : hit;
			timeline.push({
				ts,
				out: engine.onSample({
					ts,
					gap,
					sample: active.sample,
					totals: active.totals,
					windows: clearing ? clearWindows : hitWindows,
					nowAwakeMs: awakeMs,
					typical: scenario.typical ?? null,
				}),
			});
		}
	}
	const transitions = timeline.flatMap((t) => t.out);
	return {
		timeline,
		phaseStartTs,
		transitions,
		marks: timeline.flatMap((t) =>
			t.out.map((o): [string, number] => [
				`${o.event}:${o.finding.rule}`,
				t.ts,
			]),
		),
	};
}

describe.each(ROWS)("lifecycle: $name", (row) => {
	const hitMs = row.openMs + HIT_EXTRA;
	const lastHitTs = T0 + hitMs;

	it("opens on schedule, stays open until 30 min false, then resolves", () => {
		const run = simulate(row, [
			{ kind: "hit", ms: hitMs },
			{ kind: "clear", ms: CLEAR_MS },
		]);
		expect(run.marks).toEqual([
			[`open:${row.rule}`, T0 + row.openMs],
			[`resolved:${row.rule}`, run.phaseStartTs[1]! + row.resolveMs],
		]);
		const [opened, resolved] = run.transitions;
		expect(opened!.finding).toMatchObject({
			rule: row.rule,
			process: row.process,
			subject: row.subject,
			severity: row.severity,
			state: "open",
			firstSeen: T0 + row.firstSeenMs,
			lastSeen: T0 + row.openMs,
			acknowledgedAt: null,
		});
		expect(resolved!.finding).toMatchObject({
			findingId: opened!.finding.findingId,
			state: "resolved",
			firstSeen: T0 + row.firstSeenMs,
			lastSeen: lastHitTs,
		});
	});

	it("its near-miss sequence produces no transition", () => {
		const run = simulate(row, [
			{ kind: "near", ms: row.nearMs },
			{ kind: "clear", ms: CLEAR_MS },
		]);
		expect(run.marks).toEqual([]);
	});

	it("a gap inside the resolve window restarts the 30 min at the post-gap sample", () => {
		const phases: Phase[] = [{ kind: "hit", ms: hitMs }];
		let gapPhase = 1;
		if (row.gapBeforeMs !== null) {
			phases.push({ kind: "clear", ms: row.gapBeforeMs });
			gapPhase = 2;
		}
		phases.push({ kind: "clear", ms: CLEAR_MS, gapShiftMs: GAP_SHIFT });
		const run = simulate(row, phases);
		const gapTs = run.phaseStartTs[gapPhase]!;
		expect(run.marks).toEqual([
			[`open:${row.rule}`, T0 + row.openMs],
			[
				`resolved:${row.rule}`,
				gapTs + (row.resolveMs === 0 ? STEP : row.resolveMs),
			],
		]);
		expect(run.transitions[1]!.finding.lastSeen).toBe(lastHitTs);
	});
});

describe("lifecycle: carried engine cases", () => {
	const orphan = ROWS[0]!;
	const ceiling = ROWS[ROWS.length - 1]!;

	it("a gap restarts the 3-sample orphan streak", () => {
		const run = simulate(orphan, [
			{ kind: "hit", ms: STEP },
			{ kind: "hit", ms: STEP, gapShiftMs: GAP_SHIFT },
			{ kind: "hit", ms: 0 },
		]);
		const gapTs = run.phaseStartTs[1]!;
		expect(run.marks).toEqual([["open:orphan-terminal", gapTs + 2 * STEP]]);
		expect(run.transitions[0]!.finding.firstSeen).toBe(gapTs);
	});

	it("count-mismatch is suppressed when its extra id has an open orphan finding", () => {
		const extraDead: Scenario = {
			sample: (kind) =>
				build({
					overrides: {
						mainMirrors: [
							mirrorRecord(),
							...(kind === "hit"
								? [mirrorRecord({ sessionId: "term-9", live: false })]
								: []),
						],
					},
				}),
		};
		const run = simulate(extraDead, [{ kind: "hit", ms: 15 * MIN }]);
		expect(run.marks).toEqual([["open:orphan-terminal", T0 + 2 * STEP]]);
	});

	it("count-mismatch still opens for an extra id that is not an orphan", () => {
		const extraLive: Scenario = {
			sample: () =>
				build({
					overrides: {
						mainMirrors: [
							mirrorRecord(),
							mirrorRecord({ sessionId: "term-9", live: true }),
						],
					},
				}),
		};
		const run = simulate(extraLive, [{ kind: "hit", ms: 10 * MIN }]);
		expect(run.marks).toEqual([
			["open:count-mismatch", T0 + MEMORY_RULES.countMismatchMs],
		]);
	});

	it("a key that resolved and then fires again gets a new findingId", () => {
		const run = simulate(ceiling, [
			{ kind: "hit", ms: MEMORY_RULES.ceilingHoldMs },
			{ kind: "clear", ms: MEMORY_RULES.resolveAfterMs },
			{ kind: "hit", ms: MEMORY_RULES.ceilingHoldMs },
		]);
		expect(run.marks.map(([event]) => event)).toEqual([
			"open:absolute-ceiling",
			"resolved:absolute-ceiling",
			"open:absolute-ceiling",
		]);
		const [first, resolved, second] = run.transitions;
		expect(resolved!.finding.findingId).toBe(first!.finding.findingId);
		expect(second!.finding.findingId).not.toBe(first!.finding.findingId);
		expect(second!.finding.firstSeen).toBe(run.phaseStartTs[2]!);
		expect(second!.finding.firstSeen).toBeGreaterThan(
			resolved!.finding.lastSeen,
		);
	});
});
