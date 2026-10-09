import { describe, expect, it } from "vitest";
import { receiverHint } from "../../../../src/features/code-nav/monaco/receiver-hint.js";

describe("receiverHint", () => {
	it("returns the identifier before '.' as receiver", () => {
		//           1234567890123
		const line = "  runner.run();";
		expect(receiverHint(line, 10)).toEqual({ receiver: "runner" });
	});

	it("handles optional chaining and whitespace", () => {
		const line = "x = svc ?. open(k)";
		expect(receiverHint(line, line.indexOf("open") + 1)).toEqual({
			receiver: "svc",
		});
	});

	it("maps this./self./cls. to preferSameFile", () => {
		expect(receiverHint("    this.open(keys);", 10)).toEqual({
			preferSameFile: true,
		});
		expect(receiverHint("self.parse()", 6)).toEqual({ preferSameFile: true });
	});

	it("returns {} for a free call or a super call", () => {
		expect(receiverHint("  parseConfig(x)", 3)).toEqual({});
		expect(receiverHint("  super.render()", 9)).toEqual({});
	});

	it("uses only the innermost receiver of a chain", () => {
		const line = "a.b.c()";
		expect(receiverHint(line, 5)).toEqual({ receiver: "b" });
	});
});
