import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openReadOnlyStore } from "../../../../services/insights/store/read-only-store.js";
import { migrate } from "../../../../services/insights/store/schema.js";

const dirs: string[] = [];
function dbPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "ro-store-"));
	dirs.push(dir);
	return join(dir, "insights.db");
}

afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("openReadOnlyStore", () => {
	it("opens a migrated store read-only", () => {
		const path = dbPath();
		const rw = new Database(path);
		migrate(rw);
		rw.close();
		const log = vi.fn();
		const db = openReadOnlyStore(path, 4, log);
		expect(db).not.toBeNull();
		expect(db!.readonly).toBe(true);
		db!.close();
		expect(log).not.toHaveBeenCalled();
	});

	it("answers null for a missing file or an old schema, without logging", () => {
		const log = vi.fn();
		expect(openReadOnlyStore(dbPath(), 4, log)).toBeNull();
		const old = dbPath();
		new Database(old).close();
		expect(openReadOnlyStore(old, 4, log)).toBeNull();
		expect(log).not.toHaveBeenCalled();
	});

	it("answers null and logs once when the file is not a database", () => {
		const path = dbPath();
		writeFileSync(path, "definitely not sqlite ".repeat(100));
		const log = vi.fn();
		expect(openReadOnlyStore(path, 4, log)).toBeNull();
		expect(log).toHaveBeenCalledTimes(1);
	});
});
