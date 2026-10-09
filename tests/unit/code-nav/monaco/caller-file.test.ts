import { describe, expect, it } from "vitest";
import { callerFileFor } from "../../../../src/features/code-nav/monaco/caller-file.js";

describe("callerFileFor", () => {
	it("maps a provisioned file:// model under the worktree root to its relative path", () => {
		expect(
			callerFileFor("file:///wt/src/a%20b/x.ts", "/wt", "src/viewer.ts"),
		).toBe("src/a b/x.ts");
	});

	it("falls back to the active viewer file for the inmemory viewer model", () => {
		expect(callerFileFor("inmemory://model/1", "/wt", "src/viewer.ts")).toBe(
			"src/viewer.ts",
		);
	});

	it("returns undefined when neither source is available", () => {
		expect(callerFileFor("inmemory://model/1", "/wt", null)).toBeUndefined();
		expect(
			callerFileFor("file:///elsewhere/x.ts", "/wt", null),
		).toBeUndefined();
	});

	it("tolerates a missing worktree root", () => {
		expect(callerFileFor("file:///wt/x.ts", null, "src/v.ts")).toBe("src/v.ts");
	});
});
