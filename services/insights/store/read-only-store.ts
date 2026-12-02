import { existsSync } from "node:fs";
import Database from "better-sqlite3";

/**
 * Opens the insights store for the read-only worker. Answers null when there
 * is nothing usable to read: no file, a schema older than `minUserVersion`, or
 * a file that cannot be opened (corrupt, locked, EACCES). Only the last case
 * is unexpected, so only it is logged.
 */
export function openReadOnlyStore(
	path: string,
	minUserVersion: number,
	logError: (message: string, error: unknown) => void = console.error,
): Database.Database | null {
	if (!existsSync(path)) return null;
	let db: Database.Database | null = null;
	try {
		db = new Database(path, { readonly: true, fileMustExist: true });
		const version = db.pragma("user_version", { simple: true }) as number;
		if (version >= minUserVersion) return db;
	} catch (error) {
		logError("[insights] read-only store unavailable:", error);
	}
	try {
		db?.close();
	} catch {
		// already unusable
	}
	return null;
}
