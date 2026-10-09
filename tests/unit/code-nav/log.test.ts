import { afterEach, describe, expect, it, vi } from "vitest";
import { codeNavLog } from "../../../electron/code-nav/log.js";

describe("codeNavLog", () => {
	const prev = process.env.AI14ALL_DEBUG;
	afterEach(() => {
		if (prev === undefined) delete process.env.AI14ALL_DEBUG;
		else process.env.AI14ALL_DEBUG = prev;
		vi.restoreAllMocks();
	});

	it("is silent without AI14ALL_DEBUG", () => {
		delete process.env.AI14ALL_DEBUG;
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		codeNavLog("refresh.spawn", { command: "x" });
		expect(info).not.toHaveBeenCalled();
	});

	it("logs a prefixed event with fields when AI14ALL_DEBUG is set", () => {
		process.env.AI14ALL_DEBUG = "1";
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		codeNavLog("refresh.spawn", { command: "x" });
		expect(info).toHaveBeenCalledWith("[code-nav] refresh.spawn", {
			command: "x",
		});
	});
});
