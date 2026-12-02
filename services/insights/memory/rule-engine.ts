import { createHash } from "node:crypto";
import type { AppMemory, AppMemoryWindow } from "./memory-payloads.js";
import { MEMORY_RULES } from "./memory-rules.js";
import {
	type Hit,
	type MemoryRule,
	type RuleKey,
	absoluteCeilingHit,
	aboveTypicalHit,
	countMismatchHits,
	heapTrendHit,
	orphanHits,
	rendererCheckSkipped,
	unattributedGrowthHit,
} from "./rules.js";
import type { SampleTotals } from "./totals.js";

type Severity = Hit["severity"];

export interface Finding {
	findingId: string;
	appRunId: string;
	rule: MemoryRule;
	process: RuleKey["process"];
	subject: string | null;
	severity: Severity;
	state: "open" | "resolved";
	firstSeen: number;
	lastSeen: number;
	acknowledgedAt: number | null;
	evidence: Record<string, unknown>;
}

export interface TransitionContext {
	totalMB: number;
	rendererMB: number;
	mainMB: number;
	sessions: number;
	rendererStale: boolean;
}

export type Transition = {
	event: "open" | "resolved" | "acknowledged";
	finding: Finding;
	context: TransitionContext;
};

export interface EngineSampleInput {
	ts: number;
	gap: boolean;
	sample: AppMemory;
	totals: SampleTotals;
	windows: AppMemoryWindow[];
	nowAwakeMs: number;
	typical: { p25: number; p75: number; runs: number } | null;
}

export interface MemoryStatus {
	level: "critical" | "warning" | null;
	unacked: { critical: number; warning: number };
	open: { critical: number; warning: number; notice: number };
}

const BYTES_PER_MB = 2 ** 20;

const EMPTY_CONTEXT: TransitionContext = {
	totalMB: 0,
	rendererMB: 0,
	mainMB: 0,
	sessions: 0,
	rendererStale: false,
};

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

export function findingId(
	appRunId: string,
	key: RuleKey,
	firstSeen: number,
): string {
	const d = new Date(firstSeen);
	const mmdd = `${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
	const hhmm = `${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}`;
	const hex = createHash("sha1")
		.update(
			`${appRunId}|${key.rule}|${key.process}|${key.subject}|${firstSeen}`,
		)
		.digest("hex")
		.slice(0, 4);
	return `mw_${mmdd}T${hhmm}_${key.rule}_${hex}`;
}

function keyString(key: RuleKey): string {
	return `${key.rule}|${key.process ?? ""}|${key.subject ?? ""}`;
}

function contextOf(input: EngineSampleInput): TransitionContext {
	const { sample, totals } = input;
	const entries = totals.renderer === null ? null : sample.mainWindow?.entries;
	return {
		totalMB: totals.total / BYTES_PER_MB,
		rendererMB: (totals.renderer ?? 0) / BYTES_PER_MB,
		mainMB: totals.main / BYTES_PER_MB,
		sessions: entries ? entries.length : sample.mainMirrors.length,
		rendererStale: sample.rendererStale,
	};
}

/**
 * Streaks and false timers count only evaluated samples. A sample whose
 * renderer checks were skipped (rendererCheckSkipped) pauses every
 * renderer-side key: the streak neither advances nor resets, the false timer
 * neither starts nor advances, and the interval ending at that sample is not
 * counted. Only a gap resets them.
 */
interface Streak {
	key: RuleKey;
	start: number;
	samples: number;
	heldMs: number;
	lastTs: number;
}

interface FalseTimer {
	ms: number;
	lastTs: number;
}

interface OpenEntry {
	finding: Finding;
	falseTimer: FalseTimer | null;
}

/**
 * Every streak and open-finding false timer, as plain JSON, as of the last
 * applied sample (`asOfTs`, null before the first). Restoring it and applying
 * the samples after `asOfTs` rebuilds the state an uninterrupted engine holds,
 * however long a renderer pause has held a streak or timer.
 */
export interface EngineStateSnapshot {
	asOfTs: number | null;
	streaks: Streak[];
	falseTimers: Array<FalseTimer & { key: RuleKey }>;
	context: TransitionContext;
}

function ruleKeyOf(finding: Finding): RuleKey {
	return {
		rule: finding.rule,
		process: finding.process,
		subject: finding.subject,
	};
}

export function createRuleEngine(deps: {
	appRunId: string;
	rules?: typeof MEMORY_RULES;
}) {
	const { appRunId } = deps;
	const rules = deps.rules ?? MEMORY_RULES;
	let streaks = new Map<string, Streak>();
	let openByKey = new Map<string, OpenEntry>();
	let lastContext: TransitionContext = EMPTY_CONTEXT;
	let asOfTs: number | null = null;

	function holdReached(streak: Streak): boolean {
		switch (streak.key.rule) {
			case "orphan-terminal":
				return streak.samples >= rules.orphanSamples;
			case "count-mismatch":
				return streak.heldMs >= rules.countMismatchMs;
			case "above-typical":
				return streak.heldMs >= rules.aboveTypicalHoldMs;
			case "absolute-ceiling":
				return streak.heldMs >= rules.ceilingHoldMs;
			case "heap-trend":
			case "unattributed-growth":
				return true;
		}
	}

	function evaluate(input: EngineSampleInput): Hit[] {
		const orphanSubjects = new Set<string>();
		for (const { finding } of openByKey.values()) {
			if (finding.rule === "orphan-terminal" && finding.subject !== null) {
				orphanSubjects.add(finding.subject);
			}
		}
		const hits: Hit[] = [
			...orphanHits(input.sample),
			...countMismatchHits(input.sample, orphanSubjects),
		];
		for (const hit of [
			heapTrendHit(input.windows, input.nowAwakeMs, "main"),
			heapTrendHit(input.windows, input.nowAwakeMs, "renderer"),
			unattributedGrowthHit(input.windows, input.nowAwakeMs),
			aboveTypicalHit(input.totals, input.typical),
			absoluteCeilingHit(input.totals),
		]) {
			if (hit) hits.push(hit);
		}
		return hits.filter((hit) => !rendererCheckSkipped(input.sample, hit.key));
	}

	function resolve(entry: OpenEntry, key: string): Transition {
		openByKey.delete(key);
		streaks.delete(key);
		entry.finding.state = "resolved";
		return {
			event: "resolved",
			finding: { ...entry.finding },
			context: lastContext,
		};
	}

	function apply(input: EngineSampleInput, emit: boolean): Transition[] {
		const { ts, gap } = input;
		asOfTs = ts;
		lastContext = contextOf(input);
		if (gap) {
			streaks = new Map();
			for (const entry of openByKey.values()) entry.falseTimer = null;
		}
		const skipped = (key: RuleKey) => rendererCheckSkipped(input.sample, key);
		const hits = new Map<string, Hit>();
		for (const hit of evaluate(input)) hits.set(keyString(hit.key), hit);

		const out: Transition[] = [];
		for (const [key, streak] of [...streaks]) {
			if (hits.has(key)) continue;
			if (skipped(streak.key)) streak.lastTs = ts;
			else streaks.delete(key);
		}
		for (const [key, hit] of hits) {
			const open = openByKey.get(key);
			if (open) {
				open.falseTimer = null;
				open.finding.lastSeen = ts;
				open.finding.evidence = hit.evidence;
				continue;
			}
			const streak = streaks.get(key) ?? {
				key: hit.key,
				start: ts,
				samples: 0,
				heldMs: 0,
				lastTs: ts,
			};
			streak.samples += 1;
			streak.heldMs += ts - streak.lastTs;
			streak.lastTs = ts;
			streaks.set(key, streak);
			if (!emit || !holdReached(streak)) continue;
			const finding: Finding = {
				findingId: findingId(appRunId, hit.key, streak.start),
				appRunId,
				rule: hit.key.rule,
				process: hit.key.process,
				subject: hit.key.subject,
				severity: hit.severity,
				state: "open",
				firstSeen: streak.start,
				lastSeen: ts,
				acknowledgedAt: null,
				evidence: hit.evidence,
			};
			openByKey.set(key, { finding, falseTimer: null });
			streaks.delete(key);
			out.push({
				event: "open",
				finding: { ...finding },
				context: lastContext,
			});
		}
		for (const [key, entry] of [...openByKey]) {
			if (hits.has(key)) continue;
			if (skipped(entry.finding)) {
				if (entry.falseTimer) entry.falseTimer.lastTs = ts;
				continue;
			}
			const timer = entry.falseTimer ?? { ms: 0, lastTs: ts };
			timer.ms += ts - timer.lastTs;
			timer.lastTs = ts;
			entry.falseTimer = timer;
			if (!emit || gap) continue;
			const expired =
				entry.finding.rule === "orphan-terminal" ||
				timer.ms >= rules.resolveAfterMs;
			if (expired) out.push(resolve(entry, key));
		}
		return out;
	}

	return {
		onSample(input: EngineSampleInput): Transition[] {
			return apply(input, true);
		},
		onRunEnd(_ts: number): Transition[] {
			const out = [...openByKey].map(([key, entry]) => resolve(entry, key));
			streaks = new Map();
			return out;
		},
		acknowledge(id: string, ts: number): Transition | null {
			for (const { finding } of openByKey.values()) {
				if (finding.findingId !== id) continue;
				if (finding.acknowledgedAt !== null) return null;
				finding.acknowledgedAt = ts;
				return {
					event: "acknowledged",
					finding: { ...finding },
					context: lastContext,
				};
			}
			return null;
		},
		/** Applies a sample silently: state moves, nothing opens or resolves. */
		replay(input: EngineSampleInput): void {
			apply(input, false);
		},
		snapshot(): EngineStateSnapshot {
			const falseTimers: EngineStateSnapshot["falseTimers"] = [];
			for (const { finding, falseTimer } of openByKey.values()) {
				if (falseTimer)
					falseTimers.push({ key: ruleKeyOf(finding), ...falseTimer });
			}
			return {
				asOfTs,
				streaks: [...streaks.values()].map((s) => ({
					...s,
					key: { ...s.key },
				})),
				falseTimers,
				context: { ...lastContext },
			};
		},
		/**
		 * Rebuilds state from the open findings, then `from` (state as of its
		 * `asOfTs`) when given, then `recent` (samples after it) replayed silently.
		 */
		restore(
			open: Finding[],
			recent: EngineSampleInput[],
			from: EngineStateSnapshot | null = null,
		): void {
			streaks = new Map();
			openByKey = new Map();
			lastContext = from ? { ...from.context } : EMPTY_CONTEXT;
			asOfTs = from?.asOfTs ?? null;
			for (const finding of open) {
				if (finding.state !== "open") continue;
				openByKey.set(keyString(finding), {
					finding: { ...finding },
					falseTimer: null,
				});
			}
			for (const { key, ms, lastTs } of from?.falseTimers ?? []) {
				const entry = openByKey.get(keyString(key));
				if (entry) entry.falseTimer = { ms, lastTs };
			}
			for (const streak of from?.streaks ?? []) {
				const key = keyString(streak.key);
				// A finding opened after the snapshot was taken owns its key now.
				if (!openByKey.has(key)) {
					streaks.set(key, { ...streak, key: { ...streak.key } });
				}
			}
			for (const input of recent) apply(input, false);
		},
		open(): Finding[] {
			return [...openByKey.values()].map(({ finding }) => ({ ...finding }));
		},
		status(): MemoryStatus {
			const unacked = { critical: 0, warning: 0 };
			const open = { critical: 0, warning: 0, notice: 0 };
			for (const { finding } of openByKey.values()) {
				open[finding.severity] += 1;
				if (finding.acknowledgedAt === null && finding.severity !== "notice") {
					unacked[finding.severity] += 1;
				}
			}
			const level =
				unacked.critical > 0
					? "critical"
					: unacked.warning > 0
						? "warning"
						: null;
			return { level, unacked, open };
		},
	};
}
