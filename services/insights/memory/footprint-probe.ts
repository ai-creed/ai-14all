import { execFile } from "node:child_process";
import { MEMORY_RULES } from "./memory-rules.js";

export interface FootprintResult {
	pid: number;
	footprintBytes: number;
}

export type FootprintOutcome =
	| { ok: true; results: FootprintResult[] }
	| { ok: false; reason: "missing" | "timeout" | "failed" };

export type ExecFileLike = (
	file: string,
	args: string[],
	options: { timeout: number },
	callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

const FOOTPRINT_PATH = "/usr/bin/footprint";

const UNIT_BYTES: Record<string, number> = {
	B: 1,
	KB: 1024,
	MB: 1024 ** 2,
	GB: 1024 ** 3,
	TB: 1024 ** 4,
};

// Per-process header: "<name> [<pid>]: 64-bit    Footprint: 65 MB (16384 bytes per page)".
// footprint rounds to its largest whole unit, so values are approximate.
const HEADER = /^.* \[(\d+)\]: .*Footprint: ([\d.]+) (B|KB|MB|GB|TB)\b/;

export function parseFootprintOutput(stdout: string): FootprintResult[] {
	const results: FootprintResult[] = [];
	for (const line of stdout.split("\n")) {
		const match = HEADER.exec(line);
		if (!match) continue;
		const value = Number(match[2]);
		if (!Number.isFinite(value)) continue;
		results.push({
			pid: Number(match[1]),
			footprintBytes: Math.round(value * UNIT_BYTES[match[3]]),
		});
	}
	return results;
}

type ExecError = Error & {
	code?: string | number;
	killed?: boolean;
	signal?: string | null;
};

export async function runFootprint(
	pids: number[],
	exec: ExecFileLike = defaultExec,
): Promise<FootprintOutcome> {
	if (pids.length === 0) return { ok: true, results: [] };
	const requested = new Set(pids);
	return new Promise((resolve) => {
		try {
			exec(
				FOOTPRINT_PATH,
				pids.map(String),
				{ timeout: MEMORY_RULES.footprintTimeoutMs },
				(error, stdout) => {
					if (error) {
						const err = error as ExecError;
						if (err.code === "ENOENT")
							resolve({ ok: false, reason: "missing" });
						else if (err.killed === true || err.signal === "SIGTERM")
							resolve({ ok: false, reason: "timeout" });
						else resolve({ ok: false, reason: "failed" });
						return;
					}
					resolve({
						ok: true,
						results: parseFootprintOutput(stdout).filter((r) =>
							requested.has(r.pid),
						),
					});
				},
			);
		} catch {
			resolve({ ok: false, reason: "failed" });
		}
	});
}

const defaultExec: ExecFileLike = (file, args, options, callback) =>
	execFile(file, args, options, callback);
