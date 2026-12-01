import { appendFileSync, mkdirSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import type { MemoryRule } from "./rules.js";
import type { Finding, TransitionContext } from "./rule-engine.js";

export type WarningLine =
	| {
			ts: number;
			event: "open" | "resolved" | "acknowledged";
			findingId: string;
			rule: MemoryRule;
			severity: Finding["severity"];
			appRunId: string;
			process: "main" | "renderer" | null;
			evidence: Record<string, unknown>;
			context: TransitionContext;
	  }
	| {
			ts: number;
			event: "monitor";
			appRunId: string;
			detail: {
				source: "sampler" | "worker" | "footprint";
				message: string;
				ms?: number;
			};
	  };

const MAX_BYTES = 5 * 1024 * 1024;
const FILE_NAME = "memory-warnings.jsonl";

/**
 * Append-only, agent-readable log of memory finding transitions and monitor
 * health (same best-effort pattern as PtyInputAuditLogger). Never throws.
 */
export class MemoryWarningLog {
	private readonly path: string;
	private disabled = false;

	constructor(options: { logsDir: string }) {
		this.path = join(options.logsDir, FILE_NAME);
		try {
			mkdirSync(options.logsDir, { recursive: true });
			const size = statSync(this.path, { throwIfNoEntry: false })?.size ?? 0;
			if (size > MAX_BYTES) truncateSync(this.path, 0);
		} catch {
			this.disabled = true;
		}
	}

	append(line: WarningLine): void {
		if (this.disabled) return;
		try {
			appendFileSync(this.path, `${JSON.stringify(line)}\n`, "utf8");
		} catch (e) {
			console.warn("[memory-warning-log] failed to append:", e);
			this.disabled = true;
		}
	}

	static truncate(logsDir: string): void {
		try {
			const path = join(logsDir, FILE_NAME);
			if (statSync(path, { throwIfNoEntry: false })) truncateSync(path, 0);
		} catch {
			// best-effort
		}
	}
}
