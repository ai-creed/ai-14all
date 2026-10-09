export interface DefinitionRow {
	id: number;
	qualified_name: string;
	bare_name: string;
	file: string;
	line: number;
	exported: number;
	is_default: number;
	is_declaration_only: number;
	col: number | null;
	end_line: number | null;
	end_col: number | null;
}

export interface RankInput {
	query: string;
	callerFile?: string;
	importedFiles: Set<string>;
	/** Identifier before the '.' at the call site (`GitRunner` in `GitRunner.run`). */
	receiver?: string;
	/** `this.`/`self.` call sites: same-file rows outrank imported ones. */
	preferSameFile?: boolean;
}

function dirname(p: string): string {
	const i = p.lastIndexOf("/");
	return i < 0 ? "" : p.slice(0, i);
}

function tier(row: DefinitionRow, q: RankInput): number {
	if (q.receiver) {
		// `GitRunner.run()` at the call site: the member outranks a free function
		// that merely shares the bare name.
		if (row.qualified_name === `${q.receiver}.${q.query}`) return 0;
		if (row.qualified_name === q.query) return 1;
	} else if (row.qualified_name === q.query) return 0;
	if (q.preferSameFile && q.callerFile && row.file === q.callerFile) return 2;
	if (q.importedFiles.has(row.file)) return 3;
	if (q.callerFile && dirname(row.file) === dirname(q.callerFile)) return 4;
	return 5;
}

export function rankDefinitions(
	rows: DefinitionRow[],
	q: RankInput,
): DefinitionRow[] {
	return [...rows].sort((a, b) => {
		const ta = tier(a, q);
		const tb = tier(b, q);
		if (ta !== tb) return ta - tb;
		if (a.is_declaration_only !== b.is_declaration_only)
			return a.is_declaration_only - b.is_declaration_only;
		return a.file.localeCompare(b.file);
	});
}
