import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	parseFootprintOutput,
	runFootprint,
	type ExecFileLike,
} from "../../../../services/insights/memory/footprint-probe.js";

const fixture = readFileSync(
	join(
		process.cwd(),
		"tests/unit/insights/memory/fixtures/footprint-output.txt",
	),
	"utf8",
);

const execReturning =
	(stdout: string): ExecFileLike =>
	(_file, _args, _options, callback) => {
		callback(null, stdout, "");
	};

const execFailing =
	(
		error: Partial<NodeJS.ErrnoException> & {
			killed?: boolean;
			signal?: string;
		},
	): ExecFileLike =>
	(_file, _args, _options, callback) => {
		callback(Object.assign(new Error("boom"), error), "", "");
	};

describe("parseFootprintOutput", () => {
	it("returns the per-process footprint in bytes for both fixture pids", () => {
		expect(parseFootprintOutput(fixture)).toEqual([
			{ pid: 965, footprintBytes: 65 * 1024 ** 2 },
			{ pid: 966, footprintBytes: 12 * 1024 ** 2 },
		]);
	});

	it("converts B, KB, MB and GB units", () => {
		const line = (pid: number, value: string) =>
			`P [${pid}]: 64-bit    Footprint: ${value} (16384 bytes per page)`;
		const out = [line(1, "512 B"), line(2, "96 KB"), line(3, "1.5 GB")].join(
			"\n",
		);
		expect(parseFootprintOutput(out)).toEqual([
			{ pid: 1, footprintBytes: 512 },
			{ pid: 2, footprintBytes: 96 * 1024 },
			{ pid: 3, footprintBytes: 1.5 * 1024 ** 3 },
		]);
	});

	it("returns an empty list for unrecognised output", () => {
		expect(parseFootprintOutput("nothing here")).toEqual([]);
	});
});

describe("runFootprint", () => {
	it("passes all pids in one invocation with a 2 s timeout", async () => {
		const calls: unknown[][] = [];
		const exec: ExecFileLike = (file, args, options, callback) => {
			calls.push([file, args, options]);
			callback(null, fixture, "");
		};
		const result = await runFootprint([965, 966], exec);
		expect(calls).toEqual([
			["/usr/bin/footprint", ["965", "966"], { timeout: 2000 }],
		]);
		expect(result).toEqual({
			ok: true,
			results: [
				{ pid: 965, footprintBytes: 65 * 1024 ** 2 },
				{ pid: 966, footprintBytes: 12 * 1024 ** 2 },
			],
		});
	});

	it("maps ENOENT to missing", async () => {
		expect(await runFootprint([1], execFailing({ code: "ENOENT" }))).toEqual({
			ok: false,
			reason: "missing",
		});
	});

	it("maps a timeout kill to timeout", async () => {
		expect(
			await runFootprint([1], execFailing({ killed: true, signal: "SIGTERM" })),
		).toEqual({ ok: false, reason: "timeout" });
	});

	it("maps other errors to failed", async () => {
		expect(await runFootprint([1], execFailing({ code: "1" }))).toEqual({
			ok: false,
			reason: "failed",
		});
	});

	it("drops results for pids that were not requested", async () => {
		const result = await runFootprint([965], execReturning(fixture));
		expect(result).toEqual({
			ok: true,
			results: [{ pid: 965, footprintBytes: 65 * 1024 ** 2 }],
		});
	});

	it("does not spawn for an empty pid list", async () => {
		const exec: ExecFileLike = () => {
			throw new Error("should not run");
		};
		expect(await runFootprint([], exec)).toEqual({ ok: true, results: [] });
	});
});
