import type { PushWakeAttentionSeenState } from "./push-wake-state-store.js";

// Trigger set {waiting, failed} — the top two of AGENT_ATTENTION_RANK
// (shared/models/agent-attention.ts). `ready` is EXCLUDED by operator
// decision (finished-task pings declined as noise); stale/active/idle and
// unknown values are calm (non-members).
export type PushWakeAttentionTrigger = "attention-waiting" | "attention-failed";

export type PushWakeAttentionEvent = {
	trigger: PushWakeAttentionTrigger;
	worktreeId: string;
};

// Re-arm window: after a real ping for a worktree+state, identical re-entries
// stay quiet this long. Sidebar visits clear attention reasons and prune the
// session from `sessions`, so without this stamp every visit re-armed the
// next classifier match into a fresh ping (the ping-pong loop,
// mem-2026-08-10). A different state always fires; the window is measured
// from the last FIRE — suppressed re-entries do not extend it.
export const ATTENTION_REARM_MS = 10 * 60_000;

// Pure per-session transition detector over the session report (child spec
// §2). `prev === null` is the never-baselined state: record the snapshot,
// fire nothing (firing against the unknown risks the forbidden duplicate).
// A resolved-but-empty `sessions` array is authoritative: everything absent
// prunes out of `next` (re-arms). The CALLER must not invoke this on a
// rejected poll — rejection means unavailable, and the pass is skipped with
// state untouched.
export function detectAttentionEvents(
	prev: PushWakeAttentionSeenState | null,
	sessions: ReadonlyArray<{ worktreeId: string; attention: string }>,
	now: number,
): { events: PushWakeAttentionEvent[]; next: PushWakeAttentionSeenState } {
	const events: PushWakeAttentionEvent[] = [];
	// Carry unexpired fired stamps forward — they must survive session pruning
	// (that survival IS the suppression mechanism); expired stamps are GC'd so
	// the persisted map cannot grow without bound.
	const fired: NonNullable<PushWakeAttentionSeenState["fired"]> = {};
	for (const [worktreeId, stamps] of Object.entries(prev?.fired ?? {})) {
		const kept: Partial<Record<"waiting" | "failed", number>> = {};
		for (const state of ["waiting", "failed"] as const) {
			const at = stamps?.[state];
			if (at !== undefined && now - at < ATTENTION_REARM_MS) kept[state] = at;
		}
		if (Object.keys(kept).length > 0) fired[worktreeId] = kept;
	}
	const next: PushWakeAttentionSeenState = { sessions: {}, fired };
	for (const session of sessions) {
		const attention = session.attention;
		if (attention !== "waiting" && attention !== "failed") continue;
		if (
			Object.prototype.hasOwnProperty.call(next.sessions, session.worktreeId)
		) {
			// Defensive: buildSessionReport keys sessions uniquely; if a
			// duplicate ever appears, last value wins without a second event.
			next.sessions[session.worktreeId] = attention;
			continue;
		}
		next.sessions[session.worktreeId] = attention;
		if (prev === null) continue; // null baseline: record silently
		if (prev.sessions[session.worktreeId] === attention) continue; // unchanged
		if (fired[session.worktreeId]?.[attention] !== undefined) continue; // within re-arm window
		fired[session.worktreeId] = {
			...fired[session.worktreeId],
			[attention]: now,
		};
		events.push({
			trigger:
				attention === "waiting" ? "attention-waiting" : "attention-failed",
			worktreeId: session.worktreeId,
		});
	}
	return { events, next };
}
