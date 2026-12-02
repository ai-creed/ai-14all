import type Database from "better-sqlite3";

/**
 * In-place payload rewrites of a run's memory rows, per database connection.
 * Inserts and deletes change the row count and ts span that cached run
 * summaries key on; a rewrite (a late sample merged into an aggregate or a
 * window) can leave both unchanged, so every writer that rewrites a stored
 * memory payload records it here.
 */
const rewrites = new WeakMap<Database.Database, Map<string, number>>();

export function noteMemoryRewrite(
	db: Database.Database,
	appRunId: string,
): void {
	let runs = rewrites.get(db);
	if (!runs) {
		runs = new Map();
		rewrites.set(db, runs);
	}
	runs.set(appRunId, (runs.get(appRunId) ?? 0) + 1);
}

export function memoryRewrites(
	db: Database.Database,
	appRunId: string,
): number {
	return rewrites.get(db)?.get(appRunId) ?? 0;
}
