import { describe, expect, it } from "vitest";
import type { AppMemory } from "../../../../services/insights/memory/memory-payloads.js";
import {
	createRuleEngine,
	type EngineSampleInput,
	findingId,
	type Transition,
} from "../../../../services/insights/memory/rule-engine.js";
import type { SampleTotals } from "../../../../services/insights/memory/totals.js";
import {
	mirrorRecord,
	rendererPartFixture,
	sampleFixture,
} from "./fixtures.js";

const MB = 1024 * 1024;
const GB = 1024 * MB;
const STEP = 30_000;
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 1, 15, 40);

function totalsFixture(ruleTotal: number): SampleTotals {
	return {
		main: 150 * MB,
		renderer: 300 * MB,
		insightsWindow: null,
		gpu: null,
		helpers: { bytes: 0, measured: true },
		terminalsEst: 0,
		terminalsEstBySide: { renderer: 0, main: 0 },
		total: ruleTotal,
		ruleTotal,
		notAttributed: 450 * MB,
		mainHeap: 60 * MB,
		rendererHeap: 100 * MB,
	};
}

interface InputOptions {
	gap?: boolean;
	ceiling?: boolean;
	mismatch?: boolean;
	orphan?: boolean;
	sample?: AppMemory;
}

function input(ts: number, opts: InputOptions = {}): EngineSampleInput {
	const sample =
		opts.sample ??
		sampleFixture({
			expectedMainSessionIds: opts.mismatch ? ["term-1", "term-2"] : ["term-1"],
			mainMirrors: opts.orphan
				? [mirrorRecord(), mirrorRecord({ sessionId: "term-9", live: false })]
				: [mirrorRecord()],
			...(opts.orphan ? { expectedMainSessionIds: ["term-1", "term-9"] } : {}),
		});
	return {
		ts,
		gap: opts.gap ?? false,
		sample,
		totals: totalsFixture(opts.ceiling ? 4 * GB : 1 * GB),
		windows: [],
		nowAwakeMs: ts - T0,
		typical: null,
	};
}

type Engine = ReturnType<typeof createRuleEngine>;

/** Renderer registry missing `term-2`; `stale` makes the renderer check unknown. */
function mismatchSample(stale: boolean): AppMemory {
	return sampleFixture({
		rendererStale: stale,
		mainWindow: rendererPartFixture({
			expected: [
				{ terminalSessionId: "term-1", processSessionId: "proc-1" },
				{ terminalSessionId: "term-2", processSessionId: "proc-2" },
			],
		}),
	});
}

function feed(
	engine: Engine,
	from: number,
	to: number,
	opts: InputOptions = {},
): Transition[] {
	const out: Transition[] = [];
	for (let ts = from; ts <= to; ts += STEP) {
		out.push(...engine.onSample(input(ts, opts)));
	}
	return out;
}

function events(transitions: Transition[]): string[] {
	return transitions.map((t) => `${t.event}:${t.finding.rule}`);
}

describe("createRuleEngine", () => {
	it("opens absolute-ceiling only after 5 minutes", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		expect(feed(engine, T0, T0 + 4.5 * MIN, { ceiling: true })).toEqual([]);
		const opened = engine.onSample(input(T0 + 5 * MIN, { ceiling: true }));
		expect(events(opened)).toEqual(["open:absolute-ceiling"]);
		const finding = opened[0]!.finding;
		expect(finding.firstSeen).toBe(T0);
		expect(finding.lastSeen).toBe(T0 + 5 * MIN);
		expect(finding.state).toBe("open");
		expect(finding.appRunId).toBe("run-1");
		expect(finding.severity).toBe("warning");
		expect(opened[0]!.context).toEqual({
			totalMB: 4096,
			rendererMB: 300,
			mainMB: 150,
			sessions: 1,
			rendererStale: false,
		});
	});

	it("updates evidence and lastSeen without re-emitting while open", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 5 * MIN, { ceiling: true });
		expect(
			feed(engine, T0 + 5.5 * MIN, T0 + 8 * MIN, { ceiling: true }),
		).toEqual([]);
		expect(engine.open()).toHaveLength(1);
		expect(engine.open()[0]!.lastSeen).toBe(T0 + 8 * MIN);
	});

	it("resolves after 30 minutes of false samples", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 5 * MIN, { ceiling: true });
		const start = T0 + 5.5 * MIN;
		expect(feed(engine, start, start + 29.5 * MIN)).toEqual([]);
		const resolved = engine.onSample(input(start + 30 * MIN));
		expect(events(resolved)).toEqual(["resolved:absolute-ceiling"]);
		expect(resolved[0]!.finding.state).toBe("resolved");
		expect(engine.open()).toEqual([]);
	});

	it("a true sample resets the resolve timer", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 5 * MIN, { ceiling: true });
		feed(engine, T0 + 5.5 * MIN, T0 + 25 * MIN);
		engine.onSample(input(T0 + 25.5 * MIN, { ceiling: true }));
		expect(feed(engine, T0 + 26 * MIN, T0 + 55 * MIN)).toEqual([]);
		expect(events(engine.onSample(input(T0 + 56 * MIN)))).toEqual([
			"resolved:absolute-ceiling",
		]);
	});

	it("sleep/resume: a suspend gap restarts the resolve timer and never resolves", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 5 * MIN, { ceiling: true });
		feed(engine, T0 + 5.5 * MIN, T0 + 15 * MIN);
		const resume = T0 + 75 * MIN;
		const out = [
			...engine.onSample(input(resume, { gap: true })),
			...feed(engine, resume + STEP, resume + 20 * MIN),
		];
		expect(out).toEqual([]);
		expect(engine.open()).toHaveLength(1);
		expect(events(engine.onSample(input(resume + 30 * MIN)))).toEqual([
			"resolved:absolute-ceiling",
		]);
	});

	it("capture toggle: a 20-min hole restarts streaks without re-opening an open finding", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		const opened = feed(engine, T0, T0 + 10 * MIN, { mismatch: true });
		expect(events(opened)).toEqual(["open:count-mismatch"]);
		const id = opened[0]!.finding.findingId;
		feed(engine, T0 + 10.5 * MIN, T0 + 13 * MIN, {
			mismatch: true,
			ceiling: true,
		});
		const back = T0 + 33 * MIN;
		const out = [
			...engine.onSample(
				input(back, { gap: true, mismatch: true, ceiling: true }),
			),
			...feed(engine, back + STEP, back + 4.5 * MIN, {
				mismatch: true,
				ceiling: true,
			}),
		];
		expect(out).toEqual([]);
		expect(engine.open().map((f) => f.findingId)).toEqual([id]);
		expect(
			events(
				engine.onSample(
					input(back + 5 * MIN, { mismatch: true, ceiling: true }),
				),
			),
		).toEqual(["open:absolute-ceiling"]);
	});

	it("count-mismatch 9 min + gap + 9 min never opens", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		const resume = T0 + 69 * MIN;
		const out = [
			...feed(engine, T0, T0 + 9 * MIN, { mismatch: true }),
			...engine.onSample(input(resume, { gap: true, mismatch: true })),
			...feed(engine, resume + STEP, resume + 9 * MIN, { mismatch: true }),
		];
		expect(out).toEqual([]);
		expect(
			events(engine.onSample(input(resume + 10 * MIN, { mismatch: true }))),
		).toEqual(["open:count-mismatch"]);
	});

	it("orphan opens on the 3rd consecutive sample and resolves on the first sample without it", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		expect(feed(engine, T0, T0 + STEP, { orphan: true })).toEqual([]);
		const opened = engine.onSample(input(T0 + 2 * STEP, { orphan: true }));
		expect(events(opened)).toEqual(["open:orphan-terminal"]);
		expect(opened[0]!.finding.subject).toBe("term-9");
		expect(opened[0]!.finding.severity).toBe("critical");
		expect(events(engine.onSample(input(T0 + 3 * STEP)))).toEqual([
			"resolved:orphan-terminal",
		]);
	});

	it("an orphan does not resolve on a gap sample", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 2 * STEP, { orphan: true });
		expect(engine.onSample(input(T0 + 60 * MIN, { gap: true }))).toEqual([]);
		expect(events(engine.onSample(input(T0 + 60 * MIN + STEP)))).toEqual([
			"resolved:orphan-terminal",
		]);
	});

	it("acknowledge emits acknowledged, clears the badge, keeps the finding open", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 5 * MIN, { ceiling: true });
		expect(engine.status()).toEqual({
			level: "warning",
			unacked: { critical: 0, warning: 1 },
			open: { critical: 0, warning: 1, notice: 0 },
		});
		const id = engine.open()[0]!.findingId;
		const ack = engine.acknowledge(id, T0 + 6 * MIN);
		expect(ack?.event).toBe("acknowledged");
		expect(ack?.finding.acknowledgedAt).toBe(T0 + 6 * MIN);
		expect(engine.status().level).toBeNull();
		expect(engine.status().unacked).toEqual({ critical: 0, warning: 0 });
		expect(engine.open().map((f) => f.findingId)).toEqual([id]);
		expect(engine.acknowledge(id, T0 + 7 * MIN)).toBeNull();
		expect(engine.acknowledge("mw_unknown", T0 + 7 * MIN)).toBeNull();
	});

	it("status level is critical when an unacked critical finding is open", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 5 * MIN, { ceiling: true, orphan: true });
		expect(engine.status().level).toBe("critical");
		expect(engine.status().unacked).toEqual({ critical: 1, warning: 1 });
	});

	it("restore + hit sample never re-emits open for an already-open key", () => {
		const first = createRuleEngine({ appRunId: "run-1" });
		feed(first, T0, T0 + 5 * MIN, { ceiling: true });
		const open = first.open();

		const recent: EngineSampleInput[] = [];
		for (let ts = T0; ts <= T0 + 5 * MIN; ts += STEP) {
			recent.push(input(ts, { ceiling: true }));
		}
		const engine = createRuleEngine({ appRunId: "run-1" });
		engine.restore(open, recent);
		expect(engine.open().map((f) => f.findingId)).toEqual([open[0]!.findingId]);
		expect(engine.onSample(input(T0 + 5.5 * MIN, { ceiling: true }))).toEqual(
			[],
		);
	});

	it("restore rebuilds streaks from recent samples", () => {
		const recent: EngineSampleInput[] = [];
		for (let ts = T0; ts <= T0 + 4.5 * MIN; ts += STEP) {
			recent.push(input(ts, { ceiling: true }));
		}
		const engine = createRuleEngine({ appRunId: "run-1" });
		engine.restore([], recent);
		expect(engine.open()).toEqual([]);
		expect(
			events(engine.onSample(input(T0 + 5 * MIN, { ceiling: true }))),
		).toEqual(["open:absolute-ceiling"]);
	});

	it("restore rebuilds the resolve timer of an open finding", () => {
		const first = createRuleEngine({ appRunId: "run-1" });
		feed(first, T0, T0 + 5 * MIN, { ceiling: true });
		const open = first.open();
		const recent: EngineSampleInput[] = [];
		for (let ts = T0 + 5.5 * MIN; ts <= T0 + 35 * MIN; ts += STEP) {
			recent.push(input(ts));
		}
		const engine = createRuleEngine({ appRunId: "run-1" });
		engine.restore(open, recent);
		expect(events(engine.onSample(input(T0 + 35.5 * MIN)))).toEqual([
			"resolved:absolute-ceiling",
		]);
	});

	it("snapshot is null-asOf JSON before any sample and tracks the last applied ts", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		expect(engine.snapshot().asOfTs).toBeNull();
		feed(engine, T0, T0 + MIN, { ceiling: true });
		const snap = engine.snapshot();
		expect(snap.asOfTs).toBe(T0 + MIN);
		expect(JSON.parse(JSON.stringify(snap))).toEqual(snap);
	});

	it("restore from a snapshot keeps a streak paused by stale renderer samples", () => {
		const fresh = { sample: mismatchSample(false) };
		const stale = { sample: mismatchSample(true) };
		const first = createRuleEngine({ appRunId: "run-1" });
		feed(first, T0, T0 + 9 * MIN, fresh);
		feed(first, T0 + 9.5 * MIN, T0 + 129 * MIN, stale);
		const snap = JSON.parse(JSON.stringify(first.snapshot()));

		const engine = createRuleEngine({ appRunId: "run-1" });
		engine.restore(first.open(), [], snap);
		const tail = (e: Engine) =>
			feed(e, T0 + 129.5 * MIN, T0 + 130 * MIN, fresh);
		const expected = tail(first);
		expect(events(expected)).toEqual(["open:count-mismatch"]);
		expect(tail(engine)).toEqual(expected);
	});

	it("restore from a snapshot keeps an open finding's false timer, then replays", () => {
		const first = createRuleEngine({ appRunId: "run-1" });
		feed(first, T0, T0 + 5 * MIN, { ceiling: true });
		feed(first, T0 + 5.5 * MIN, T0 + 20 * MIN);
		const snap = JSON.parse(JSON.stringify(first.snapshot()));
		const recent: EngineSampleInput[] = [];
		for (let ts = T0 + 20.5 * MIN; ts <= T0 + 35 * MIN; ts += STEP) {
			recent.push(input(ts));
		}
		const engine = createRuleEngine({ appRunId: "run-1" });
		engine.restore(first.open(), recent, snap);
		expect(engine.snapshot().asOfTs).toBe(T0 + 35 * MIN);
		expect(events(engine.onSample(input(T0 + 35.5 * MIN)))).toEqual([
			"resolved:absolute-ceiling",
		]);
	});

	it("replay applies a sample silently", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		for (let ts = T0; ts <= T0 + 5 * MIN; ts += STEP) {
			engine.replay(input(ts, { ceiling: true }));
		}
		expect(engine.open()).toEqual([]);
		expect(engine.snapshot().asOfTs).toBe(T0 + 5 * MIN);
		expect(
			events(engine.onSample(input(T0 + 5.5 * MIN, { ceiling: true }))),
		).toEqual(["open:absolute-ceiling"]);
	});

	it("onRunEnd resolves every open finding", () => {
		const engine = createRuleEngine({ appRunId: "run-1" });
		feed(engine, T0, T0 + 10 * MIN, { ceiling: true, mismatch: true });
		const out = engine.onRunEnd(T0 + 11 * MIN);
		expect(events(out).sort()).toEqual([
			"resolved:absolute-ceiling",
			"resolved:count-mismatch",
		]);
		expect(out.every((t) => t.finding.state === "resolved")).toBe(true);
		expect(engine.open()).toEqual([]);
		expect(engine.status().level).toBeNull();
	});
});

describe("findingId", () => {
	it("is deterministic and matches the log-ref shape", () => {
		const key = {
			rule: "heap-trend" as const,
			process: "renderer" as const,
			subject: null,
		};
		const id = findingId("run-1", key, T0);
		expect(id).toMatch(/^mw_\d{4}T\d{4}_[a-z-]+_[0-9a-f]{4}$/);
		expect(id.startsWith("mw_1201T1540_heap-trend_")).toBe(true);
		expect(findingId("run-1", key, T0)).toBe(id);
		expect(findingId("run-2", key, T0)).not.toBe(id);
	});
});
