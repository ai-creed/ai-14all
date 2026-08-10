import { describe, it, expect } from "vitest";
import {
	ATTENTION_REARM_MS,
	detectAttentionEvents,
} from "../../../services/xbp/push-wake-attention-detector";
import type { PushWakeAttentionSeenState } from "../../../services/xbp/push-wake-state-store";

const s = (worktreeId: string, attention: string) => ({
	worktreeId,
	attention,
});
const seen = (
	sessions: Record<string, "waiting" | "failed">,
	fired: PushWakeAttentionSeenState["fired"] = {},
): PushWakeAttentionSeenState => ({ sessions, fired });

// Fixed base instant for every test; suppression windows are relative to it.
const T = 1_000_000;

describe("detectAttentionEvents", () => {
	it("null baseline: records trigger-set members without firing", () => {
		const { events, next } = detectAttentionEvents(
			null,
			[s("a", "waiting"), s("b", "failed"), s("c", "active")],
			T,
		);
		expect(events).toEqual([]);
		expect(next).toEqual(seen({ a: "waiting", b: "failed" }));
	});

	it("established-empty seen-state fires first-sight for the same snapshot", () => {
		const { events } = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		expect(events).toEqual([{ trigger: "attention-waiting", worktreeId: "a" }]);
	});

	it("non-member -> waiting fires; non-member -> failed fires", () => {
		expect(
			detectAttentionEvents(seen({}), [s("a", "waiting")], T).events,
		).toEqual([{ trigger: "attention-waiting", worktreeId: "a" }]);
		expect(
			detectAttentionEvents(seen({}), [s("a", "failed")], T).events,
		).toEqual([{ trigger: "attention-failed", worktreeId: "a" }]);
	});

	it("changed value inside the set fires, both directions", () => {
		expect(
			detectAttentionEvents(seen({ a: "waiting" }), [s("a", "failed")], T)
				.events,
		).toEqual([{ trigger: "attention-failed", worktreeId: "a" }]);
		expect(
			detectAttentionEvents(seen({ a: "failed" }), [s("a", "waiting")], T)
				.events,
		).toEqual([{ trigger: "attention-waiting", worktreeId: "a" }]);
	});

	it("unchanged member never re-fires", () => {
		expect(
			detectAttentionEvents(seen({ a: "waiting" }), [s("a", "waiting")], T)
				.events,
		).toEqual([]);
		expect(
			detectAttentionEvents(seen({ a: "failed" }), [s("a", "failed")], T)
				.events,
		).toEqual([]);
	});

	it("member -> non-member re-arms (drops from next) without firing", () => {
		const { events, next } = detectAttentionEvents(
			seen({ a: "waiting" }),
			[s("a", "active")],
			T,
		);
		expect(events).toEqual([]);
		expect(next).toEqual(seen({}));
	});

	it("re-armed session with no prior fired stamp fires again on re-entry (pre-upgrade state files)", () => {
		const step1 = detectAttentionEvents(
			seen({ a: "waiting" }),
			[s("a", "active")],
			T,
		);
		const step2 = detectAttentionEvents(step1.next, [s("a", "waiting")], T);
		expect(step2.events).toEqual([
			{ trigger: "attention-waiting", worktreeId: "a" },
		]);
	});

	it("unknown attention values are ignored (treated as non-member)", () => {
		const { events, next } = detectAttentionEvents(
			seen({ a: "waiting" }),
			[s("a", "definitely-not-a-state")],
			T,
		);
		expect(events).toEqual([]);
		expect(next).toEqual(seen({}));
	});

	it("ready is excluded by operator decision", () => {
		expect(
			detectAttentionEvents(seen({}), [s("a", "ready")], T).events,
		).toEqual([]);
	});

	it("last-session-disappears/reappears: valid empty report prunes; reappearance without a fired stamp fires as first sight", () => {
		const pruned = detectAttentionEvents(seen({ a: "waiting" }), [], T);
		expect(pruned.events).toEqual([]);
		expect(pruned.next).toEqual(seen({}));
		const back = detectAttentionEvents(pruned.next, [s("a", "waiting")], T);
		expect(back.events).toEqual([
			{ trigger: "attention-waiting", worktreeId: "a" },
		]);
	});

	it("multiple sessions produce one event each, report order", () => {
		const { events } = detectAttentionEvents(
			seen({}),
			[s("a", "waiting"), s("b", "failed")],
			T,
		);
		expect(events).toEqual([
			{ trigger: "attention-waiting", worktreeId: "a" },
			{ trigger: "attention-failed", worktreeId: "b" },
		]);
	});
});

describe("detectAttentionEvents — re-arm suppression (ping-pong fix)", () => {
	it("stamps a fired entry when an event fires", () => {
		const { next } = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		expect(next.fired).toEqual({ a: { waiting: T } });
	});

	it("suppresses same-state re-entry within the re-arm window after a real fire", () => {
		const fire = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		const prune = detectAttentionEvents(fire.next, [], T + 60_000);
		expect(prune.events).toEqual([]);
		const re = detectAttentionEvents(
			prune.next,
			[s("a", "waiting")],
			T + 120_000,
		);
		expect(re.events).toEqual([]);
		expect(re.next.sessions).toEqual({ a: "waiting" });
	});

	it("fires again once the re-arm window has elapsed", () => {
		const fire = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		const prune = detectAttentionEvents(fire.next, [], T + 60_000);
		const re = detectAttentionEvents(
			prune.next,
			[s("a", "waiting")],
			T + ATTENTION_REARM_MS,
		);
		expect(re.events).toEqual([
			{ trigger: "attention-waiting", worktreeId: "a" },
		]);
	});

	it("a different state within the window still fires", () => {
		const fire = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		const flip = detectAttentionEvents(
			fire.next,
			[s("a", "failed")],
			T + 30_000,
		);
		expect(flip.events).toEqual([
			{ trigger: "attention-failed", worktreeId: "a" },
		]);
	});

	it("suppression is per worktree+state: a failed ping does not suppress the next waiting flip, and vice versa", () => {
		const w = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		const f = detectAttentionEvents(w.next, [s("a", "failed")], T + 30_000);
		expect(f.events).toHaveLength(1);
		// waiting re-entry: its own stamp (T) is still inside the window → quiet.
		const back = detectAttentionEvents(f.next, [s("a", "waiting")], T + 60_000);
		expect(back.events).toEqual([]);
	});

	it("suppressed re-entry does not extend the window", () => {
		const fire = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		const prune = detectAttentionEvents(fire.next, [], T + 60_000);
		const sup = detectAttentionEvents(
			prune.next,
			[s("a", "waiting")],
			T + 120_000,
		);
		expect(sup.events).toEqual([]);
		const prune2 = detectAttentionEvents(sup.next, [], T + 180_000);
		const re = detectAttentionEvents(
			prune2.next,
			[s("a", "waiting")],
			T + ATTENTION_REARM_MS,
		);
		expect(re.events).toEqual([
			{ trigger: "attention-waiting", worktreeId: "a" },
		]);
	});

	it("fired stamps survive session pruning while inside the window", () => {
		const fire = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		const prune = detectAttentionEvents(fire.next, [], T + 60_000);
		expect(prune.next.fired).toEqual({ a: { waiting: T } });
	});

	it("expired fired stamps are garbage-collected", () => {
		const fire = detectAttentionEvents(seen({}), [s("a", "waiting")], T);
		const later = detectAttentionEvents(fire.next, [], T + ATTENTION_REARM_MS);
		expect(later.next.fired).toEqual({});
	});

	it("independent worktrees keep independent stamps", () => {
		const fire = detectAttentionEvents(
			seen({}),
			[s("a", "waiting"), s("b", "waiting")],
			T,
		);
		expect(fire.events).toHaveLength(2);
		const pruneA = detectAttentionEvents(
			fire.next,
			[s("b", "waiting")],
			T + 60_000,
		);
		const reA = detectAttentionEvents(
			pruneA.next,
			[s("a", "waiting"), s("b", "waiting")],
			T + 120_000,
		);
		expect(reA.events).toEqual([]); // a suppressed, b unchanged
		expect(reA.next.sessions).toEqual({ a: "waiting", b: "waiting" });
	});
});
