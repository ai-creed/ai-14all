import type Database from "better-sqlite3";
import type { Finding } from "./rule-engine.js";

type Row = {
	finding_id: string;
	app_run_id: string;
	rule: Finding["rule"];
	process: Finding["process"];
	subject: string | null;
	severity: Finding["severity"];
	state: Finding["state"];
	first_seen: number;
	last_seen: number;
	acknowledged_at: number | null;
	evidence: string;
};

function fromRow(r: Row): Finding {
	return {
		findingId: r.finding_id,
		appRunId: r.app_run_id,
		rule: r.rule,
		process: r.process,
		subject: r.subject,
		severity: r.severity,
		state: r.state,
		firstSeen: r.first_seen,
		lastSeen: r.last_seen,
		acknowledgedAt: r.acknowledged_at,
		evidence: JSON.parse(r.evidence) as Record<string, unknown>,
	};
}

export function upsertFinding(db: Database.Database, f: Finding): void {
	db.prepare(
		`INSERT OR REPLACE INTO memory_findings
			(finding_id, app_run_id, rule, process, subject, severity, state,
			 first_seen, last_seen, acknowledged_at, evidence)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		f.findingId,
		f.appRunId,
		f.rule,
		f.process,
		f.subject,
		f.severity,
		f.state,
		f.firstSeen,
		f.lastSeen,
		f.acknowledgedAt,
		JSON.stringify(f.evidence),
	);
}

export function loadOpenFindings(
	db: Database.Database,
	appRunId: string,
): Finding[] {
	return (
		db
			.prepare(
				`SELECT * FROM memory_findings
				 WHERE app_run_id = ? AND state = 'open'
				 ORDER BY first_seen, finding_id`,
			)
			.all(appRunId) as Row[]
	).map(fromRow);
}

export function listFindings(
	db: Database.Database,
	appRunId: string,
): Finding[] {
	return (
		db
			.prepare(
				`SELECT * FROM memory_findings
				 WHERE app_run_id = ?
				 ORDER BY first_seen DESC, finding_id`,
			)
			.all(appRunId) as Row[]
	).map(fromRow);
}

export function ackFinding(
	db: Database.Database,
	findingId: string,
	ts: number,
): Finding | null {
	db.prepare(
		`UPDATE memory_findings SET acknowledged_at = ?
		 WHERE finding_id = ? AND acknowledged_at IS NULL`,
	).run(ts, findingId);
	const row = db
		.prepare(`SELECT * FROM memory_findings WHERE finding_id = ?`)
		.get(findingId) as Row | undefined;
	return row ? fromRow(row) : null;
}

export function pruneFindings(db: Database.Database, cutoffMs: number): void {
	db.prepare(`DELETE FROM memory_findings WHERE last_seen < ?`).run(cutoffMs);
}
