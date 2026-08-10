import { describe, expect, it } from "vitest";
import {
	isAgentProcess,
	classifyOutput,
} from "../../../src/features/terminals/logic/agent-attention";

describe("isAgentProcess", () => {
	const positives: Array<[string, string | null]> = [
		["claude", "claude"],
		["codex", "codex"],
		["claude-code", "claude-code"],
		["claude --print", "claude --print"],
		["codex chat", "codex chat"],
		["/usr/local/bin/claude --print", "/usr/local/bin/claude --print"],
		["npx codex", "npx codex"],
		["npx claude --help", "npx claude --help"],
		["codex", null],
		["claude", null],
		["claude-code", null],
		// Label-as-command: agent CLIs may set OSC title with flags or argv-style values.
		// Detection must use first-token logic on the label, mirroring command-side rules.
		["claude --print", null],
		["codex chat", null],
		["/usr/local/bin/claude --print", null],
		// --- Superseded by spec §3's deliberate detection widening (unification
		// onto detectAgentProvider) — these were negatives under the old
		// first-token-only KNOWN_AGENTS matcher and are now positives. ---
		// (a) command matching widens from first-token-only to token-anywhere for
		// claude/codex/ezio (whisper-mount parity): "claude" is a trailing token.
		["echo claude", "echo claude"],
		// (c) label matching widens to loose word-boundary: with the command
		// itself unmatched (a hyphenated suffix breaks the command regex), the
		// label (same string here) still matches "codex"/"claude" as a
		// hyphen-bounded word.
		["npm run codex-test", "npm run codex-test"],
		["claude-stub", "claude-stub"],
		["claude-fake --x", "claude-fake --x"],
		// (c) label matching widens to anywhere-in-string word-boundary matching
		// (not first-token-only), for adHoc shells (command null).
		["working on codex", null],
		["start claude", null],
		["label only — codex", null],
		["label only — claude-code", null],
	];
	const negatives: Array<[string, string | null]> = [
		["", ""],
		["shell 1", null],
		["", null],
		// Version-suffixed binaries are deliberately NOT detected (spec §3: the
		// old KNOWN_AGENTS numeric-suffix rule is dropped). The command matcher
		// already rejects `claude-1.2.3`, and matchLabel's `(?!-\d)` guard keeps
		// the loose label path from re-detecting it when label === command.
		["claude-1.2.3", "claude-1.2.3"],
		["claude-1.2.3", null],
	];

	for (const [label, command] of positives) {
		it(`matches: label=${JSON.stringify(label)} command=${JSON.stringify(command)}`, () => {
			expect(isAgentProcess(label, command)).toBe(true);
		});
	}
	for (const [label, command] of negatives) {
		it(`rejects: label=${JSON.stringify(label)} command=${JSON.stringify(command)}`, () => {
			expect(isAgentProcess(label, command)).toBe(false);
		});
	}

	it("detects an agent invoked via a Windows backslash path", () => {
		expect(isAgentProcess("", "C:\\tools\\bin\\claude --print")).toBe(true);
		expect(isAgentProcess("", "C:\\tools\\bin\\codex")).toBe(true);
	});
});

describe("isAgentProcess — unified detection (spec §3, D3)", () => {
	it("detects all five providers by command", () => {
		expect(isAgentProcess("shell", "claude")).toBe(true);
		expect(isAgentProcess("shell", "codex --full-auto")).toBe(true);
		expect(isAgentProcess("shell", "ezio")).toBe(true);
		expect(isAgentProcess("shell", "ai-ezio")).toBe(true);
		expect(isAgentProcess("shell", "agent")).toBe(true); // cursor
		expect(isAgentProcess("shell", "agy")).toBe(true); // antigravity
	});

	it("detects absolute paths and npx forms (claude/codex/ezio)", () => {
		expect(isAgentProcess("shell", "/usr/local/bin/claude --resume abc")).toBe(
			true,
		);
		expect(isAgentProcess("shell", "npx claude")).toBe(true);
		expect(isAgentProcess("shell", "npx codex")).toBe(true);
		expect(isAgentProcess("shell", "npx ezio")).toBe(true);
		expect(isAgentProcess("shell", "claude-code")).toBe(true);
	});

	it("detects whisper-mount forms for whisper-capable providers", () => {
		expect(isAgentProcess("shell", "whisper collab mount claude")).toBe(true);
		expect(isAgentProcess("shell", "whisper collab mount codex")).toBe(true);
		expect(isAgentProcess("shell", "whisper collab mount ezio")).toBe(true);
	});

	it("falls back to the label for adHoc shells (command null)", () => {
		expect(isAgentProcess("claude", null)).toBe(true);
		// Loose word-boundary label matching is a deliberate widening (spec §3):
		// matches what the provider badge already did.
		expect(isAgentProcess("Claude Code", null)).toBe(true);
		expect(isAgentProcess("ezio", null)).toBe(true);
		expect(isAgentProcess("plain shell", null)).toBe(false);
	});

	it("rejects argument-position generics and near-misses", () => {
		expect(isAgentProcess("shell", "npx agent")).toBe(false);
		expect(isAgentProcess("shell", "npm run agent")).toBe(false);
		expect(isAgentProcess("shell", "python -m agy")).toBe(false);
		expect(isAgentProcess("shell", "claudette")).toBe(false);
		expect(isAgentProcess("shell", "claude-helper")).toBe(false);
		expect(isAgentProcess("shell", "ai-ezio-helper")).toBe(false);
		// Version-suffix parity deliberately dropped (spec §3).
		expect(isAgentProcess("shell", "claude-1.2.3")).toBe(false);
	});
});

describe("classifyOutput", () => {
	it("returns waiting for y/n prompt", () => {
		expect(classifyOutput("Continue? [y/N]")).toBe("waiting");
	});
	it("returns waiting for permission prompt", () => {
		expect(classifyOutput("Allow this command? (yes/no)")).toBe("waiting");
	});
	it("no longer treats a bare question-ended line as waiting (push-noise fix)", () => {
		// Any-line-ending-in-? was the classifier's loudest false-positive source
		// (prose, scrollback, dialogs); real prompts are caught by the explicit
		// signatures below.
		expect(classifyOutput("What should I do next?")).toBe("active");
	});
	it("returns failed for error", () => {
		expect(classifyOutput("Error: build failed")).toBe("failed");
	});
	it("returns failed for exception", () => {
		expect(classifyOutput("uncaught exception in worker")).toBe("failed");
	});
	it("returns ready for completion", () => {
		expect(classifyOutput("implementation complete")).toBe("ready");
	});
	it("returns ready for tests pass", () => {
		expect(classifyOutput("All checks passed")).toBe("ready");
	});
	it("returns active for non-empty neutral output", () => {
		expect(classifyOutput("compiling module foo")).toBe("active");
	});
	it("returns null for empty chunk", () => {
		expect(classifyOutput("   ")).toBeNull();
	});
	it("prefers waiting over ready in mixed chunks", () => {
		expect(classifyOutput("done. Continue? [y/N]")).toBe("waiting");
	});
	it("prefers failed over ready in mixed chunks", () => {
		expect(classifyOutput("tests pass\nerror: post-step crashed")).toBe(
			"failed",
		);
	});
});

describe("classifyOutput — tightened trigger set (push-noise fix)", () => {
	it("classifies a select-dialog footer as waiting", () => {
		expect(
			classifyOutput("Enter to select · ↑/↓ to navigate · Esc to cancel"),
		).toBe("waiting");
	});
	it("classifies an esc-to-cancel hint as waiting", () => {
		expect(classifyOutput("Press Esc to cancel")).toBe("waiting");
	});
	it("classifies a do-you-want question as waiting", () => {
		expect(classifyOutput("Do you want to proceed?")).toBe("waiting");
	});
	it("classifies a would-you-like question as waiting", () => {
		expect(classifyOutput("Would you like me to continue with the fix")).toBe(
			"waiting",
		);
	});
	it("does not treat a question mark mid-prose as waiting", () => {
		expect(classifyOutput("perhaps we should check the config?")).toBe(
			"active",
		);
	});
	it("does not treat the bare word 'failed' as failed (grep/test output)", () => {
		expect(classifyOutput("Found 3 matches for 'failed' in output.log")).toBe(
			"active",
		);
	});
	it("does not treat a bare failing-test count as failed", () => {
		expect(classifyOutput("2 tests failed, 40 passed")).toBe("active");
	});
	it("does not treat the bare word 'error' as failed", () => {
		expect(classifyOutput("retrying after transient error in fetch")).toBe(
			"active",
		);
	});
	it("keeps the error-colon-zero guard (error: 0 is not a failure)", () => {
		expect(classifyOutput("error: 0 problems found")).toBe("active");
	});
	it("classifies colon-anchored Error: as failed", () => {
		expect(classifyOutput("Error: ENOENT no such file")).toBe("failed");
	});
	it("classifies fatal: as failed", () => {
		expect(classifyOutput("fatal: not a git repository")).toBe("failed");
	});
	it("classifies an uncaught exception as failed", () => {
		expect(classifyOutput("uncaught exception in worker")).toBe("failed");
	});
	it("classifies a ✗ line mark as failed", () => {
		expect(classifyOutput("✗ renders without crashing")).toBe("failed");
	});
	it("classifies failed-with-exit-code as failed", () => {
		expect(classifyOutput("process failed with exit code 1")).toBe("failed");
	});
	it("still prefers waiting over failed in mixed chunks", () => {
		expect(classifyOutput("Error: boom\nDo you want to retry?")).toBe(
			"waiting",
		);
	});
	it("classifies a Go/Rust panic as failed", () => {
		expect(classifyOutput("panic: runtime error: index out of range")).toBe(
			"failed",
		);
	});
	it("classifies a Python traceback as failed", () => {
		expect(
			classifyOutput('Traceback (most recent call last):\n  File "app.py"'),
		).toBe("failed");
	});
});

describe("classifyOutput — Claude Code mode footer (RC1)", () => {
	it("does not classify the persistent bypass-permissions footer as waiting", () => {
		expect(
			classifyOutput("⏵⏵ bypass permissions on (shift+tab to cycle)"),
		).toBeNull();
	});
	it("does not classify the accept-edits footer as waiting", () => {
		expect(
			classifyOutput("⏵⏵ accept edits on (shift+tab to cycle)"),
		).toBeNull();
	});
	it("does not classify the plan-mode footer as waiting", () => {
		expect(classifyOutput("⏸ plan mode on (shift+tab to cycle)")).toBeNull();
	});
	it("ignores the footer but still detects a real failure in the same chunk", () => {
		expect(
			classifyOutput(
				"error: build failed\n⏵⏵ bypass permissions on (shift+tab to cycle)",
			),
		).toBe("failed");
	});
	it("ignores the footer but still detects completion in the same chunk", () => {
		expect(
			classifyOutput(
				"implementation complete\n⏵⏵ bypass permissions on (shift+tab to cycle)",
			),
		).toBe("ready");
	});
	it("strips footer but classifies remaining neutral output as active", () => {
		expect(
			classifyOutput(
				"compiling module foo\n⏵⏵ bypass permissions on (shift+tab to cycle)",
			),
		).toBe("active");
	});
	it("still classifies a genuine permission prompt (not the footer) as waiting", () => {
		expect(classifyOutput("Grant write permission to continue? (yes/no)")).toBe(
			"waiting",
		);
	});
});

describe("classifyOutput — telemetry", () => {
	it("emits a classifier event when verdict is non-active", () => {
		const emitted: unknown[] = [];
		const result = classifyOutput("Error: something exploded", {
			emit: (e) => emitted.push(e),
		});
		expect(result).toBe("failed");
		expect(emitted).toHaveLength(1);
		expect(emitted[0]).toMatchObject({
			type: "classifier",
			state: "failed",
			matchedPattern: expect.any(String),
		});
	});
	it("does not emit when verdict is neutral/active", () => {
		const emitted: unknown[] = [];
		classifyOutput("Hello there, plain output.", {
			emit: (e) => emitted.push(e),
		});
		expect(emitted).toHaveLength(0);
	});
	it("does not emit for empty chunks (null verdict)", () => {
		const emitted: unknown[] = [];
		const result = classifyOutput("   ", { emit: (e) => emitted.push(e) });
		expect(result).toBeNull();
		expect(emitted).toHaveLength(0);
	});
	it("emits the actual matched pattern source and a truncated input sample", () => {
		const emitted: Array<{
			matchedPattern: string;
			state: string;
			inputSample: string;
			inputPrev: string;
		}> = [];
		const longChunk = `Continue? [y/N] ${"x".repeat(800)}`;
		classifyOutput(longChunk, {
			emit: (e) =>
				emitted.push(
					e as {
						matchedPattern: string;
						state: string;
						inputSample: string;
						inputPrev: string;
					},
				),
		});
		expect(emitted).toHaveLength(1);
		expect(emitted[0].state).toBe("waiting");
		expect(emitted[0].matchedPattern.length).toBeGreaterThan(0);
		expect(new RegExp(emitted[0].matchedPattern, "i").test("y/n")).toBe(true);
		expect(emitted[0].inputSample.length).toBe(500);
		expect(emitted[0].inputPrev).toBe("");
	});
	it("does not throw and still classifies when no emit is supplied", () => {
		expect(classifyOutput("Error: boom")).toBe("failed");
	});
});

import {
	deriveStale,
	mapToProcessAttentionState,
	rankAgentAttention,
	shouldReplaceAgentAttentionReason,
} from "../../../src/features/terminals/logic/agent-attention";
import type {
	AgentAttentionReason,
	AgentAttentionReasonsBySource,
} from "../../../shared/models/agent-attention";
import { STALE_THRESHOLD_MS } from "../../../shared/models/agent-attention";

const reason = (
	state: AgentAttentionReason["state"],
	source: AgentAttentionReason["source"],
): AgentAttentionReason => ({
	state,
	source,
	summary: state,
	nextAction: null,
	reportedAt: 0,
});

describe("deriveStale", () => {
	it("a waiting reason quiet past the threshold is stale unless cleared after its activity", () => {
		expect(deriveStale(200_000, 0, null)).toBe(true); // never cleared → stale
		expect(deriveStale(200_000, 0, 150_000)).toBe(false); // cleared after activity → not stale
		expect(deriveStale(5_000, 0, null)).toBe(false); // within threshold → not stale
	});
	it("returns false when lastActivityAt is null", () => {
		expect(deriveStale(1_000_000, null, null)).toBe(false);
	});
	it("returns false just under threshold", () => {
		expect(deriveStale(STALE_THRESHOLD_MS - 1, 0, null)).toBe(false);
	});
	it("returns true at exactly the threshold", () => {
		expect(deriveStale(STALE_THRESHOLD_MS, 0, null)).toBe(true);
	});
	it("returns true above threshold", () => {
		expect(deriveStale(STALE_THRESHOLD_MS + 1, 0, null)).toBe(true);
	});
	it("returns false when agentAttentionClearedAt >= lastActivityAt (already viewed)", () => {
		expect(deriveStale(STALE_THRESHOLD_MS + 1_000, 0, 500)).toBe(false);
	});
	it("returns true again once new activity happens after clear", () => {
		expect(deriveStale(2 * STALE_THRESHOLD_MS, STALE_THRESHOLD_MS, 500)).toBe(
			true,
		);
	});
});

describe("shouldReplaceAgentAttentionReason", () => {
	it("returns true when current is undefined", () => {
		expect(
			shouldReplaceAgentAttentionReason(
				undefined,
				reason("active", "terminal"),
			),
		).toBe(true);
	});
	it("returns true when next is equal rank to current (refresh)", () => {
		expect(
			shouldReplaceAgentAttentionReason(
				reason("waiting", "terminal"),
				reason("waiting", "terminal"),
			),
		).toBe(true);
	});
	it("returns true when next is stronger than current", () => {
		expect(
			shouldReplaceAgentAttentionReason(
				reason("active", "terminal"),
				reason("waiting", "terminal"),
			),
		).toBe(true);
	});
	it("returns false when next is weaker than current (do not downgrade)", () => {
		expect(
			shouldReplaceAgentAttentionReason(
				reason("waiting", "terminal"),
				reason("active", "terminal"),
			),
		).toBe(false);
		expect(
			shouldReplaceAgentAttentionReason(
				reason("failed", "lifecycle"),
				reason("ready", "lifecycle"),
			),
		).toBe(false);
	});
});

describe("rankAgentAttention", () => {
	it("returns idle when reasons empty and not stale", () => {
		expect(rankAgentAttention({}, false)).toBe("idle");
	});
	it("returns stale when stale and no stronger reason", () => {
		expect(rankAgentAttention({}, true)).toBe("stale");
	});
	it("stale beats active (active rank < stale rank)", () => {
		expect(
			rankAgentAttention({ terminal: reason("active", "terminal") }, true),
		).toBe("stale");
	});
	it("ready beats stale", () => {
		const reasons: AgentAttentionReasonsBySource = {
			terminal: reason("ready", "terminal"),
		};
		expect(rankAgentAttention(reasons, true)).toBe("ready");
	});
	it("failed beats ready across sources", () => {
		const reasons: AgentAttentionReasonsBySource = {
			lifecycle: reason("failed", "lifecycle"),
			terminal: reason("ready", "terminal"),
		};
		expect(rankAgentAttention(reasons, false)).toBe("failed");
	});
	it("waiting beats failed", () => {
		const reasons: AgentAttentionReasonsBySource = {
			lifecycle: reason("failed", "lifecycle"),
			mcp: reason("waiting", "mcp"),
		};
		expect(rankAgentAttention(reasons, false)).toBe("waiting");
	});
	it("MCP active does not downgrade lifecycle failed", () => {
		const reasons: AgentAttentionReasonsBySource = {
			lifecycle: reason("failed", "lifecycle"),
			mcp: reason("active", "mcp"),
		};
		expect(rankAgentAttention(reasons, false)).toBe("failed");
	});
});

describe("mapToProcessAttentionState", () => {
	it("waiting -> actionRequired", () => {
		expect(mapToProcessAttentionState("waiting")).toBe("actionRequired");
	});
	it("failed -> actionRequired", () => {
		expect(mapToProcessAttentionState("failed")).toBe("actionRequired");
	});
	it("ready -> activity", () => {
		expect(mapToProcessAttentionState("ready")).toBe("activity");
	});
	it("active -> activity", () => {
		expect(mapToProcessAttentionState("active")).toBe("activity");
	});
	it("stale -> activity", () => {
		expect(mapToProcessAttentionState("stale")).toBe("activity");
	});
	it("idle -> idle", () => {
		expect(mapToProcessAttentionState("idle")).toBe("idle");
	});
});

describe("shouldReplaceAgentAttentionReason — workflow source", () => {
	const reason = (
		source: "mcp" | "terminal" | "lifecycle" | "workflow",
		state: "waiting" | "ready" | "failed" | "active",
		reportedAt: number,
	) => ({ state, source, summary: "s", nextAction: null, reportedAt });

	it("same-source workflow: newer report wins regardless of rank", () => {
		expect(
			shouldReplaceAgentAttentionReason(
				reason("workflow", "waiting", 100),
				reason("workflow", "ready", 200),
			),
		).toBe(true);
	});

	it("same-source workflow: older report is ignored", () => {
		expect(
			shouldReplaceAgentAttentionReason(
				reason("workflow", "ready", 200),
				reason("workflow", "waiting", 100),
			),
		).toBe(false);
	});

	it("workflow vs other sources stays on the rank gate", () => {
		expect(
			shouldReplaceAgentAttentionReason(
				reason("terminal", "waiting", 100),
				reason("workflow", "active", 200),
			),
		).toBe(false);
	});
});
