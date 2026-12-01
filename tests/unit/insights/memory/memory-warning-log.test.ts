import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	MemoryWarningLog,
	type WarningLine,
} from "../../../../services/insights/memory/memory-warning-log.js";

const OPEN: WarningLine = {
	ts: 1,
	event: "open",
	findingId: "f1",
	rule: "heap-trend",
	severity: "warning",
	appRunId: "run-1",
	process: "renderer",
	evidence: { slopeMBPerH: 4 },
	context: {
		totalMB: 1,
		rendererMB: 1,
		mainMB: 1,
		sessions: 1,
		rendererStale: false,
	},
};
const MONITOR: WarningLine = {
	ts: 2,
	event: "monitor",
	appRunId: "run-1",
	detail: { source: "footprint", message: "failed", ms: 2000 },
};

describe("MemoryWarningLog", () => {
	let dir: string;
	let file: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mem-warn-"));
		file = join(dir, "memory-warnings.jsonl");
	});
	afterEach(() => {
		if (existsSync(dir)) chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes one valid JSON object per line", () => {
		const log = new MemoryWarningLog({ logsDir: dir });
		log.append(OPEN);
		log.append(MONITOR);
		const lines = readFileSync(file, "utf8").split("\n");
		expect(lines.pop()).toBe("");
		expect(lines.map((l) => JSON.parse(l))).toEqual([OPEN, MONITOR]);
	});

	it("creates a missing logs dir", () => {
		const nested = join(dir, "a", "b");
		new MemoryWarningLog({ logsDir: nested }).append(MONITOR);
		expect(existsSync(join(nested, "memory-warnings.jsonl"))).toBe(true);
	});

	it("truncates a file over 5 MB at construction", () => {
		writeFileSync(file, Buffer.alloc(5 * 1024 * 1024 + 1, 97));
		new MemoryWarningLog({ logsDir: dir });
		expect(statSync(file).size).toBe(0);
	});

	it("keeps a file at or under 5 MB", () => {
		writeFileSync(file, Buffer.alloc(5 * 1024 * 1024, 97));
		new MemoryWarningLog({ logsDir: dir });
		expect(statSync(file).size).toBe(5 * 1024 * 1024);
	});

	it("does not throw when the dir is unwritable", () => {
		chmodSync(dir, 0o500);
		const log = new MemoryWarningLog({ logsDir: join(dir, "sub") });
		expect(() => log.append(OPEN)).not.toThrow();
	});

	it("does not throw when appending fails after construction", () => {
		const log = new MemoryWarningLog({ logsDir: dir });
		rmSync(dir, { recursive: true, force: true });
		expect(() => log.append(OPEN)).not.toThrow();
		expect(() => log.append(OPEN)).not.toThrow();
	});

	it("static truncate empties an existing file", () => {
		writeFileSync(file, "x\n");
		MemoryWarningLog.truncate(dir);
		expect(statSync(file).size).toBe(0);
	});

	it("static truncate is a no-op when the file is absent", () => {
		expect(() => MemoryWarningLog.truncate(dir)).not.toThrow();
		expect(existsSync(file)).toBe(false);
	});
});
