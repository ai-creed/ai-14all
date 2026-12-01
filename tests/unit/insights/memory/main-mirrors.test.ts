import { describe, expect, it } from "vitest";
import {
	collectMainMirrors,
	type MirrorLike,
} from "../../../../services/insights/memory/main-mirrors";

const mirror = (rowsHeld = 30): MirrorLike => ({
	cols: 80,
	altScreen: false,
	rowsHeld,
});

describe("collectMainMirrors", () => {
	it("counts a live adopted mirror once", () => {
		const m = mirror();
		const out = collectMainMirrors({
			service: [{ sessionId: "s1", mirror: m }],
			catalog: [{ sessionId: "s1", mirror: m }],
			liveSessionIds: new Set(["s1"]),
		});
		expect(out.records).toHaveLength(1);
		expect(out.records[0]).toMatchObject({ live: true, adopted: true });
		expect(out.expectedMainSessionIds).toEqual(["s1"]);
		expect(out.duplicateMirrorIds).toEqual([]);
	});

	it("keeps an adopted mirror after its PTY exited", () => {
		const out = collectMainMirrors({
			service: [],
			catalog: [{ sessionId: "s1", mirror: mirror() }],
			liveSessionIds: new Set(),
		});
		expect(out.records).toHaveLength(1);
		expect(out.records[0]).toMatchObject({ live: false, adopted: true });
		expect(out.expectedMainSessionIds).toEqual(["s1"]);
	});

	it("marks a plain shell live and not adopted", () => {
		const out = collectMainMirrors({
			service: [{ sessionId: "s1", mirror: mirror() }],
			catalog: [],
			liveSessionIds: new Set(["s1"]),
		});
		expect(out.records[0]).toMatchObject({ live: true, adopted: false });
	});

	it("reports distinct mirror objects sharing an id as duplicates", () => {
		const out = collectMainMirrors({
			service: [{ sessionId: "s1", mirror: mirror() }],
			catalog: [{ sessionId: "s1", mirror: mirror() }],
			liveSessionIds: new Set(["s1"]),
		});
		expect(out.records).toHaveLength(2);
		expect(out.duplicateMirrorIds).toEqual(["s1"]);
	});

	it("returns sorted expected ids from live and catalog ids", () => {
		const out = collectMainMirrors({
			service: [],
			catalog: [{ sessionId: "b", mirror: mirror() }],
			liveSessionIds: new Set(["c", "a"]),
		});
		expect(out.expectedMainSessionIds).toEqual(["a", "b", "c"]);
	});
});
