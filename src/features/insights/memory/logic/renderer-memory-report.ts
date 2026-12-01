import type { RendererMemoryReport } from "../../../../../shared/models/memory-report";
import type { ProcessSession } from "../../../../../shared/models/process-session";
import type { WorkspaceState } from "../../../../../shared/models/workspace-state";
import type { TerminalRegistry } from "../../../terminals/logic/terminal-registry";

/** Process sessions of every hydrated workspace; the registry holds output for all of them. */
export function collectLiveProcessSessions(
	workspaceIds: string[],
	getState: (id: string) => WorkspaceState | null,
): ProcessSession[] {
	const out: ProcessSession[] = [];
	for (const id of workspaceIds) {
		const state = getState(id);
		if (state) out.push(...Object.values(state.processSessionsById));
	}
	return out;
}

/** Ids and provider only; label and command never enter the report. */
export function buildRendererMemoryReport(
	stats: ReturnType<TerminalRegistry["stats"]>,
	processSessions: ProcessSession[],
	isReleased: (id: string) => boolean,
): RendererMemoryReport {
	const byTerminal = new Map<string, ProcessSession>();
	for (const session of processSessions) {
		if (session.terminalSessionId !== null) {
			byTerminal.set(session.terminalSessionId, session);
		}
	}
	const entries = stats.map((stat) => {
		const owner = byTerminal.get(stat.sessionId);
		return {
			...stat,
			processSessionId: owner?.id ?? null,
			workspaceId: owner?.workspaceId ?? null,
			worktreeId: owner?.worktreeId ?? null,
			provider: owner?.provider ?? null,
			removed: owner === undefined,
		};
	});
	const expected = processSessions.flatMap((session) =>
		session.terminalSessionId !== null && !isReleased(session.terminalSessionId)
			? [
					{
						terminalSessionId: session.terminalSessionId,
						processSessionId: session.id,
					},
				]
			: [],
	);
	return { entries, expected };
}

/** Process session id to label, for display only; never sent to main. */
export function processLabelIndex(
	processSessions: ProcessSession[],
): Record<string, string> {
	return Object.fromEntries(processSessions.map((s) => [s.id, s.label]));
}
