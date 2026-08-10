// src/features/workspace/logic/resolve-worktree-observe-state.ts
import {
	AGENT_ATTENTION_RANK,
	STALE_THRESHOLD_MS,
	type AgentAttentionReason,
	type AgentAttentionReasonsBySource,
	type AgentAttentionSource,
	type AgentAttentionState,
	type AgentProvider,
} from "../../../../shared/models/agent-attention";
import type { ProcessSession } from "../../../../shared/models/process-session";
import type { WorktreeSession } from "../../../../shared/models/worktree-session";

export type ResolvedObserveState = {
	attention: AgentAttentionState;
	summary: string;
	nextAction: string | null;
	source: AgentAttentionSource;
	provider: AgentProvider | null;
	updatedAt: number;
};

// Red-reason retirement, mirroring the sidebar's buildWorktreeAttentionDisplay
// (spec §4.2): a waiting/failed reason is retired once the user cleared it
// (clear at-or-after its reportedAt) or once it has gone quiet past
// STALE_THRESHOLD_MS. Without this, the ecosystem report (samantha snapshot,
// xavier session-report, push-wake detector) carries fossil reds the app's own
// UI stopped showing. `ready` never retires here — same as the sidebar.
function isRetired(
	reason: AgentAttentionReason,
	clearedAt: number | null,
	now: number,
): boolean {
	if (reason.state !== "waiting" && reason.state !== "failed") return false;
	if (clearedAt !== null && reason.reportedAt <= clearedAt) return true;
	return now - reason.reportedAt >= STALE_THRESHOLD_MS;
}

function pickTopReason(
	reasons: AgentAttentionReasonsBySource,
): AgentAttentionReason | null {
	let best: AgentAttentionReason | null = null;
	for (const reason of Object.values(reasons)) {
		if (!reason) continue;
		if (
			best === null ||
			AGENT_ATTENTION_RANK[reason.state] >= AGENT_ATTENTION_RANK[best.state]
		)
			best = reason;
	}
	return best;
}

export function resolveWorktreeObserveState(
	session: WorktreeSession,
	processSessionsById: Record<string, ProcessSession>,
	now: number,
): ResolvedObserveState {
	const activeProcess = session.activeProcessSessionId
		? processSessionsById[session.activeProcessSessionId]
		: undefined;
	// Process reasons first; session reasons win on equal rank (session is the
	// agent's own MCP/workflow report). Each scope retires against its OWN clear
	// timestamp — a session-level clear has no authority over process reasons.
	const merged: AgentAttentionReasonsBySource = {};
	const scopes: Array<{
		reasons: AgentAttentionReasonsBySource | undefined;
		clearedAt: number | null;
	}> = [
		{
			reasons: activeProcess?.agentAttentionReasons,
			clearedAt: activeProcess?.agentAttentionClearedAt ?? null,
		},
		{
			reasons: session.agentAttentionReasons,
			clearedAt: session.agentAttentionClearedAt ?? null,
		},
	];
	for (const scope of scopes) {
		for (const reason of Object.values(scope.reasons ?? {})) {
			if (!reason) continue;
			if (isRetired(reason, scope.clearedAt, now)) continue;
			merged[reason.source] = reason;
		}
	}
	const top = pickTopReason(merged);
	return {
		attention: top?.state ?? "idle",
		summary: top?.summary ?? "",
		nextAction: top?.nextAction ?? null,
		source: top?.source ?? "terminal",
		provider: activeProcess?.provider ?? null,
		updatedAt: top?.reportedAt ?? 0,
	};
}
