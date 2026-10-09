import type { DefinitionRowPayload } from "../../../../shared/contracts/commands.js";

/**
 * Which definition Find References is about. At a declaration the row whose
 * file and start line are under the cursor wins (two same-named functions must
 * not swap references); at a call site the top-ranked definition is used.
 */
export function pickReferenceTarget(
	defs: DefinitionRowPayload[],
	callerFile: string | undefined,
	lineNumber: number,
): DefinitionRowPayload | undefined {
	if (callerFile) {
		const here = defs.find(
			(d) => d.file === callerFile && d.line === lineNumber,
		);
		if (here) return here;
	}
	return defs[0];
}
