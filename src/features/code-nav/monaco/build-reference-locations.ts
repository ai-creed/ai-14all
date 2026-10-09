// Monaco-free (see build-definition-locations.ts for why).
import type { ReferenceRowPayload } from "../../../../shared/contracts/commands.js";
import type { ProvisionRef } from "./model-provisioner.js";

export type RefRow = ReferenceRowPayload;

export interface BuiltRefLocation {
	uriString: string;
	range: {
		startLine: number;
		startCol: number;
		endLine: number;
		endCol: number;
	};
}

/**
 * Provision a file:// model per reference and map cortex's inclusive 1-indexed
 * end column to Monaco's exclusive one (+1). Unprovisionable rows are omitted;
 * order is preserved.
 */
export async function buildReferenceLocations(
	rows: RefRow[],
	ref: ProvisionRef,
	ensureModel: (ref: ProvisionRef, relFile: string) => Promise<string | null>,
): Promise<BuiltRefLocation[]> {
	const located = await Promise.all(
		rows.map(async (r) => {
			const uriString = await ensureModel(ref, r.file);
			if (!uriString) return null;
			return {
				uriString,
				range: {
					startLine: r.line,
					startCol: r.col,
					endLine: r.end_line,
					endCol: r.end_col + 1,
				},
			} satisfies BuiltRefLocation;
		}),
	);
	return located.filter((l): l is BuiltRefLocation => l !== null);
}
