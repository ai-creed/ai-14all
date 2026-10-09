import { describe, expect, it, vi } from "vitest";
import {
	buildReferenceLocations,
	type RefRow,
} from "../../../../src/features/code-nav/monaco/build-reference-locations.js";

const ref = { workspaceId: "ws1", worktreeId: "/wt", worktreeRoot: "/wt" };

function row(over: Partial<RefRow>): RefRow {
	return {
		file: "src/x.ts",
		line: 1,
		col: 1,
		end_line: 1,
		end_col: 1,
		kind: "call",
		resolved: 1,
		caller_qualified_name: "f",
		...over,
	};
}

describe("buildReferenceLocations", () => {
	it("maps inclusive cortex end columns to Monaco's exclusive end", async () => {
		const ensure = vi.fn(async (_r, rel: string) => `file:///wt/${rel}`);
		const out = await buildReferenceLocations(
			[row({ file: "src/a.ts", line: 8, col: 5, end_line: 8, end_col: 20 })],
			ref,
			ensure,
		);
		expect(out).toEqual([
			{
				uriString: "file:///wt/src/a.ts",
				range: { startLine: 8, startCol: 5, endLine: 8, endCol: 21 },
			},
		]);
	});

	it("omits rows whose model cannot be provisioned and preserves order", async () => {
		const ensure = vi.fn(async (_r, rel: string) =>
			rel === "bin.png" ? null : `file:///wt/${rel}`,
		);
		const out = await buildReferenceLocations(
			[
				row({ file: "bin.png" }),
				row({ file: "src/b.ts", line: 2 }),
				row({ file: "src/a.ts", line: 3 }),
			],
			ref,
			ensure,
		);
		expect(out.map((l) => l.uriString)).toEqual([
			"file:///wt/src/b.ts",
			"file:///wt/src/a.ts",
		]);
	});
});
