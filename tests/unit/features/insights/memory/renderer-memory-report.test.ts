import { describe, expect, it } from "vitest";
import type { ProcessSession } from "../../../../../shared/models/process-session";
import type { WorkspaceState } from "../../../../../shared/models/workspace-state";
import {
	buildRendererMemoryReport,
	collectLiveProcessSessions,
	processLabelIndex,
} from "../../../../../src/features/insights/memory/logic/renderer-memory-report";
import type { TerminalRegistry } from "../../../../../src/features/terminals/logic/terminal-registry";

type Stats = ReturnType<TerminalRegistry["stats"]>;

const SECRET_LABEL = "secret-label-xyz";
const SECRET_COMMAND = "secret-command --token abc";

function session(
	id: string,
	workspaceId: string,
	terminalSessionId: string | null,
	overrides: Partial<ProcessSession> = {},
): ProcessSession {
	return {
		id,
		workspaceId,
		worktreeId: `wt-${workspaceId}`,
		terminalSessionId,
		origin: "adHoc",
		presetId: null,
		label: SECRET_LABEL,
		command: SECRET_COMMAND,
		status: "running",
		lastActivityAt: null,
		lastOutputPreview: null,
		exitCode: null,
		pinned: false,
		attentionState: "idle",
		agentAttentionReasons: {},
		agentAttentionClearedAt: null,
		agentDetected: false,
		provider: null,
		resumeCommand: null,
		resumePending: false,
		...overrides,
	} as ProcessSession;
}

function stateOf(...sessions: ProcessSession[]): WorkspaceState {
	return {
		selectedWorktreeId: null,
		commandPresets: [],
		processSessionsById: Object.fromEntries(sessions.map((s) => [s.id, s])),
		sessionsByWorktreeId: {},
		nextAdHocNumberByWorktreeId: {},
	};
}

function stat(sessionId: string, released = false): Stats[number] {
	return {
		sessionId,
		rowsHeld: 10,
		cols: 80,
		altScreen: false,
		attached: false,
		released,
	};
}

const notReleased = () => false;

describe("renderer memory report", () => {
	const a = session("pa", "A", "ta", { provider: "claude" });
	const b = session("pb", "B", "tb");
	const stats = [stat("ta"), stat("tb")];

	it("attributes terminals of inactive and active workspaces alike", () => {
		const states: Record<string, WorkspaceState> = {
			A: stateOf(a),
			B: stateOf(b),
		};
		const get = (id: string) => states[id] ?? null;
		const report = buildRendererMemoryReport(
			stats,
			collectLiveProcessSessions(["A", "B"], get),
			notReleased,
		);
		expect(report.entries).toEqual([
			expect.objectContaining({
				sessionId: "ta",
				processSessionId: "pa",
				workspaceId: "A",
				worktreeId: null,
				provider: "claude",
				removed: false,
			}),
			expect.objectContaining({
				sessionId: "tb",
				processSessionId: "pb",
				workspaceId: "B",
				removed: false,
			}),
		]);
		expect(report.expected).toEqual([
			{ terminalSessionId: "ta", processSessionId: "pa" },
			{ terminalSessionId: "tb", processSessionId: "pb" },
		]);
		const swapped = buildRendererMemoryReport(
			stats,
			collectLiveProcessSessions(["B", "A"], get),
			notReleased,
		);
		expect([...swapped.entries!].sort(bySession)).toEqual(report.entries);
		expect([...swapped.expected!].sort(byTerminal)).toEqual(report.expected);
	});

	it("marks an entry removed once its process session is gone", () => {
		const states: Record<string, WorkspaceState> = {
			A: stateOf(),
			B: stateOf(b),
		};
		const report = buildRendererMemoryReport(
			stats,
			collectLiveProcessSessions(["A", "B"], (id) => states[id] ?? null),
			notReleased,
		);
		expect(report.entries?.[0]).toMatchObject({
			sessionId: "ta",
			processSessionId: null,
			workspaceId: null,
			worktreeId: null,
			provider: null,
			removed: true,
		});
		expect(report.expected).toEqual([
			{ terminalSessionId: "tb", processSessionId: "pb" },
		]);
	});

	it("skips null states and expects only eligible sessions", () => {
		const restarting = session("pr", "A", null);
		const noEntry = session("pn", "A", "tn");
		const released = session("px", "A", "tx");
		const sessions = collectLiveProcessSessions(["A", "Z"], (id) =>
			id === "A" ? stateOf(restarting, noEntry, released) : null,
		);
		expect(sessions).toHaveLength(3);
		const report = buildRendererMemoryReport([], sessions, (id) => id === "tx");
		expect(report.expected).toEqual([
			{ terminalSessionId: "tn", processSessionId: "pn" },
		]);
	});

	it("never sends path-derived ids", () => {
		const pathy = session("pp", "workspace:/Users/x/repo", "tp", {
			worktreeId: "/Users/x/repo/.worktrees/feat",
		});
		const safe = session("ps", "workspace:3f9a2c1b", "ts", {
			worktreeId: "/Users/x/repo/.worktrees/other",
		});
		const report = buildRendererMemoryReport(
			[stat("tp"), stat("ts")],
			[pathy, safe],
			notReleased,
		);
		expect(report.entries?.[0]).toMatchObject({
			workspaceId: null,
			worktreeId: null,
		});
		expect(report.entries?.[1]).toMatchObject({
			workspaceId: "workspace:3f9a2c1b",
			worktreeId: null,
		});
		const strings: string[] = [];
		const walk = (v: unknown): void => {
			if (typeof v === "string") strings.push(v);
			else if (v && typeof v === "object") Object.values(v).forEach(walk);
		};
		walk(report);
		for (const value of strings) {
			expect(value).not.toMatch(/^[/~]|^[A-Za-z]:\\|^\\\\/);
			expect(value).not.toContain("/");
		}
	});

	it("never serialises label or command, and indexes labels separately", () => {
		const sessions = [a];
		const report = buildRendererMemoryReport(
			[stat("ta")],
			sessions,
			notReleased,
		);
		const json = JSON.stringify(report);
		expect(json).not.toContain(SECRET_LABEL);
		expect(json).not.toContain(SECRET_COMMAND);
		expect(processLabelIndex(sessions)).toEqual({ pa: SECRET_LABEL });
	});
});

const bySession = (x: { sessionId: string }, y: { sessionId: string }) =>
	x.sessionId.localeCompare(y.sessionId);
const byTerminal = (
	x: { terminalSessionId: string },
	y: { terminalSessionId: string },
) => x.terminalSessionId.localeCompare(y.terminalSessionId);
