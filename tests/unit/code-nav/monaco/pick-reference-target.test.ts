import { describe, expect, it } from "vitest";
import { pickReferenceTarget } from "../../../../src/features/code-nav/monaco/pick-reference-target.js";
import type { DefinitionRowPayload } from "../../../../shared/contracts/commands.js";

function row(over: Partial<DefinitionRowPayload>): DefinitionRowPayload {
	return {
		id: 0,
		qualified_name: "parseConfig",
		bare_name: "parseConfig",
		file: "src/utils.ts",
		line: 1,
		exported: 1,
		is_default: 0,
		is_declaration_only: 0,
		col: null,
		end_line: null,
		end_col: null,
		...over,
	};
}

describe("pickReferenceTarget", () => {
	it("prefers the definition under the cursor when invoked at a declaration", () => {
		const defs = [
			row({ id: 1, file: "src/utils.ts", line: 1 }),
			row({ id: 2, file: "src/utils2.ts", line: 1 }),
		];
		expect(pickReferenceTarget(defs, "src/utils2.ts", 1)?.id).toBe(2);
	});

	it("falls back to the top-ranked definition at a call site", () => {
		const defs = [
			row({ id: 1, file: "src/utils.ts", line: 1 }),
			row({ id: 2, file: "src/utils2.ts", line: 1 }),
		];
		expect(pickReferenceTarget(defs, "src/index.ts", 6)?.id).toBe(1);
		expect(pickReferenceTarget(defs, undefined, 6)?.id).toBe(1);
	});

	it("returns undefined for no definitions", () => {
		expect(pickReferenceTarget([], "src/x.ts", 1)).toBeUndefined();
	});
});
