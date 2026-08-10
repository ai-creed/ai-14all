import {
	AGENT_ATTENTION_RANK,
	STALE_THRESHOLD_MS,
	type AgentAttentionReason,
	type AgentAttentionReasonsBySource,
	type AgentAttentionState,
} from "../../../../shared/models/agent-attention";
import type { ProcessAttentionState } from "../../../../shared/models/process-session";
import { detectAgentProvider } from "../../workspace/logic/agent-provider-detection";

// Single detection mechanism (spec D3): a process is an agent iff the provider
// badge logic recognizes it. When `command` is null (adHoc shells), detection
// falls through to the label, which may itself be a command-shaped string set
// via OSC title — detectAgentProvider handles both.
export function isAgentProcess(label: string, command: string | null): boolean {
	return detectAgentProvider(command, label, null) !== null;
}

// Deliberately narrow trigger sets: these run against raw pty chunks from ANY
// agent output (test runs, greps, scrollback), and a waiting/failed verdict
// escalates off-box (sidebar red, samantha event, phone push). Bare words
// ("failed", "error", any line ending in "?") false-fire constantly; only
// explicit prompt-UI signatures and anchored failure shapes may match. MCP
// self-reporting supersedes these heuristics entirely (spec §5/RC2).
const WAITING_PATTERNS = [
	/\b(?:y\/n|yes\/no)\b/i,
	/\bcontinue\?/i,
	/\b(?:do you want|would you like)\b/i,
	/\b(approve|permission|authori[sz]e)\b/i,
	/\benter to (?:select|confirm|continue|submit)\b/i,
	/\besc(?:ape)? to (?:cancel|exit|go back|interrupt)\b/i,
];
const FAILED_PATTERNS = [
	/\b(?:error|fatal|exception|panic):(?!\s*0\b)/i,
	/\b(?:uncaught|unhandled)\s+(?:exception|error|rejection)\b/i,
	/\bTraceback \(most recent call last\)/,
	/(?:^|\n)\s*[✗✘✕×]\s/,
	/\bfailed with exit code\b/i,
];
const READY_PATTERNS = [
	/\b(done|completed|complete)\b/i,
	/\bimplementation complete\b/i,
	/\bready for review\b/i,
	/\btests? (?:pass|passed)\b/i,
	/\ball checks passed\b/i,
];

/**
 * Telemetry hook for {@link classifyOutput}. Invoked ONLY when the classifier
 * produces a non-`active` actionable verdict (`waiting` | `failed` | `ready`);
 * never on neutral/active output or empty chunks. This non-active gate is the
 * throttle — `classifyOutput` runs per terminal chunk on a hot path, so the
 * emit must not fire on every chunk.
 *
 * The emit is purely additive: it does not change the return value or any
 * existing caller's behavior.
 */
export type ClassifierTelemetryEvent = {
	type: "classifier";
	// Only the non-active actionable verdicts are ever emitted. `stale` is part
	// of the IPC contract's classifier state union but is derived elsewhere
	// (deriveStale), never produced by classifyOutput — kept here so the emit
	// payload matches the channel contract without a cast at the callsite.
	state: Extract<AgentAttentionState, "waiting" | "ready" | "failed" | "stale">;
	matchedPattern: string;
	inputSample: string;
	inputPrev: string;
};

export type ClassifyOutputOptions = {
	emit?: (event: ClassifierTelemetryEvent) => void;
};

function firstMatch(patterns: readonly RegExp[], text: string): RegExp | null {
	for (const p of patterns) {
		if (p.test(text)) return p;
	}
	return null;
}

// Claude Code (and similar TUIs) render a persistent mode footer line such as
// "⏵⏵ bypass permissions on (shift+tab to cycle)" / "⏵⏵ accept edits on (…)" /
// "⏸ plan mode on (…)". It repaints on every redraw even while the agent sits
// idle at the prompt. Classifying that chrome as `active` pins the process at
// "activity" forever (the perpetual-cooking card). The "(shift+tab to cycle)"
// suffix is the stable signature across all three modes. Strip those lines
// before classifying so a redraw-only chunk yields no signal (null). RC2
// (MCP supersede) is the backstop if the footer wording ever drifts.
const MODE_FOOTER_LINE = /\(\s*shift\s*\+\s*tab to cycle\s*\)/i;

function stripModeFooter(chunk: string): string {
	return chunk
		.split("\n")
		.filter((line) => !MODE_FOOTER_LINE.test(line))
		.join("\n");
}

export function classifyOutput(
	chunk: string,
	options?: ClassifyOutputOptions,
): AgentAttentionState | null {
	const text = stripModeFooter(chunk).trim();
	if (text.length === 0) return null;

	const waiting = firstMatch(WAITING_PATTERNS, text);
	const failed = waiting ? null : firstMatch(FAILED_PATTERNS, text);
	const ready = waiting || failed ? null : firstMatch(READY_PATTERNS, text);

	let state: ClassifierTelemetryEvent["state"];
	let matched: RegExp;
	if (waiting) {
		state = "waiting";
		matched = waiting;
	} else if (failed) {
		state = "failed";
		matched = failed;
	} else if (ready) {
		state = "ready";
		matched = ready;
	} else {
		return "active";
	}

	// Reached only on a non-active actionable verdict — the hot-path throttle.
	options?.emit?.({
		type: "classifier",
		state,
		matchedPattern: matched.source,
		inputSample: chunk.slice(0, 500),
		inputPrev: "",
	});

	return state;
}

export function deriveStale(
	now: number,
	lastActivityAt: number | null,
	agentAttentionClearedAt: number | null,
): boolean {
	if (lastActivityAt === null) return false;
	if (now - lastActivityAt < STALE_THRESHOLD_MS) return false;
	if (
		agentAttentionClearedAt !== null &&
		lastActivityAt <= agentAttentionClearedAt
	) {
		return false;
	}
	return true;
}

export function shouldReplaceAgentAttentionReason(
	current: AgentAttentionReason | undefined,
	next: AgentAttentionReason,
): boolean {
	if (!current) return true;
	// Same-source pushes from authoritative reporters (the agent's own MCP
	// report, the whisper broker's workflow events) overwrite without the
	// rank gate: the latest authoritative report supersedes its prior one.
	// Ties (equal reportedAt) replace too; an older report is ignored. The
	// terminal/lifecycle classifiers stay on the rank gate — their
	// heuristic "active" output must not clobber a live "waiting" prompt.
	const authoritative =
		current.source === "mcp" || current.source === "workflow";
	if (authoritative && next.source === current.source) {
		return next.reportedAt >= current.reportedAt;
	}
	return (
		AGENT_ATTENTION_RANK[next.state] >= AGENT_ATTENTION_RANK[current.state]
	);
}

export function rankAgentAttention(
	reasons: AgentAttentionReasonsBySource,
	derivedStale: boolean,
): AgentAttentionState {
	let best: AgentAttentionState = "idle";
	const candidates: AgentAttentionState[] = [];
	for (const r of Object.values(reasons)) {
		if (r) candidates.push(r.state);
	}
	if (derivedStale) candidates.push("stale");
	for (const s of candidates) {
		if (AGENT_ATTENTION_RANK[s] > AGENT_ATTENTION_RANK[best]) best = s;
	}
	return best;
}

export function mapToProcessAttentionState(
	state: AgentAttentionState,
): ProcessAttentionState {
	if (state === "waiting" || state === "failed") return "actionRequired";
	if (state === "idle") return "idle";
	return "activity";
}
