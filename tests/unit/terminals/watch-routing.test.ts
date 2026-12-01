import { describe, expect, it } from "vitest";
import type { TerminalWatchStateEvent } from "../../../shared/contracts/events";
import {
	applyWatchEvent,
	captureBytes,
	dismissPleat,
	initialWatch,
	resolveBaseline,
	routePending,
	WATCH_BYTE_BUFFER_CAP,
	type PendingItem,
	type RoutedItem,
	type SessionWatch,
} from "../../../src/features/terminals/logic/watch-routing";

const NOW = 5000;

const owned = (
	over?: Partial<TerminalWatchStateEvent>,
): TerminalWatchStateEvent => ({
	sessionId: "term-1",
	phoneOwned: true,
	wasPhoneOwned: false,
	cols: 46,
	rows: 58,
	provider: "claude",
	label: "claude",
	since: 1000,
	...over,
});
const ended = (
	over?: Partial<TerminalWatchStateEvent>,
): TerminalWatchStateEvent =>
	owned({
		phoneOwned: false,
		wasPhoneOwned: true,
		cols: null,
		rows: null,
		...over,
	});

const out = (data: string): PendingItem => ({ kind: "output", data });
const evt = (ev: TerminalWatchStateEvent): PendingItem => ({
	kind: "event",
	ev,
});

/** Executes routed operations against a state the way the registry does. */
function fold(
	state: SessionWatch,
	routed: RoutedItem[],
	now = NOW,
): { state: SessionWatch; written: string[] } {
	const written: string[] = [];
	for (const item of routed) {
		if (item.kind === "write") written.push(item.data);
		else if (item.kind === "capture") state = captureBytes(state, item.data);
		else state = applyWatchEvent(state, item.ev, now);
	}
	return { state, written };
}

describe("applyWatchEvent (R2 state machine)", () => {
	it("freezes on phone-owned and unfreezes on watch-end, keeping the bytes", () => {
		let s = initialWatch();
		expect(s).toEqual({ owned: false, chip: null, pleat: null, bytes: "" });
		s = applyWatchEvent(s, owned(), NOW);
		expect(s.owned).toBe(true);
		expect(s.chip).toEqual({
			label: "claude",
			provider: "claude",
			since: 1000,
			cols: 46,
			rows: 58,
		});
		expect(s.pleat).toEqual({ from: 1000, to: null, cols: 46, rows: 58 });
		s = captureBytes(s, "narrow bytes");
		s = applyWatchEvent(s, ended(), NOW + 1);
		expect(s.owned).toBe(false);
		expect(s.chip).toBeNull();
		expect(s.pleat).toEqual({ from: 1000, to: NOW + 1, cols: 46, rows: 58 });
		expect(s.bytes).toBe("narrow bytes");
	});

	it("a geometry update within the SAME watch keeps the bytes; a NEW watch resets them", () => {
		let s = applyWatchEvent(initialWatch(), owned({ cols: 46 }), NOW);
		s = captureBytes(s, "a");
		s = applyWatchEvent(
			s,
			owned({ cols: 58, rows: 46, wasPhoneOwned: true }),
			NOW,
		);
		expect(s.bytes).toBe("a");
		expect(s.pleat).toMatchObject({ cols: 58, rows: 46 });
		s = applyWatchEvent(s, ended(), NOW);
		s = applyWatchEvent(s, owned({ since: 2000 }), NOW);
		expect(s.bytes).toBe("");
		expect(s.pleat).toMatchObject({ from: 2000, to: null });
	});

	it("a duplicate `ended` is a no-op (same reference, `to` and bytes untouched)", () => {
		let s = applyWatchEvent(initialWatch(), owned(), NOW);
		s = captureBytes(s, "bytes");
		s = applyWatchEvent(s, ended(), NOW + 1);
		const afterFirst = s;
		s = applyWatchEvent(s, ended({ wasPhoneOwned: false }), NOW + 99);
		expect(s).toBe(afterFirst);
		expect(s.pleat?.to).toBe(NOW + 1);
		expect(s.bytes).toBe("bytes");
	});

	it("re-asserting with the SAME since re-opens the closed pleat and keeps appending", () => {
		let s = applyWatchEvent(initialWatch(), owned(), NOW);
		s = captureBytes(s, "first");
		s = applyWatchEvent(s, ended(), NOW + 1);
		s = applyWatchEvent(s, owned(), NOW + 2);
		expect(s.pleat?.to).toBeNull();
		expect(s.owned).toBe(true);
		s = captureBytes(s, " second");
		expect(s.bytes).toBe("first second");
	});

	it("falls back to 40x10, not 0, when phone-owned carries null geometry with no prior geometry", () => {
		const s = applyWatchEvent(
			initialWatch(),
			owned({ cols: null, rows: null }),
			NOW,
		);
		expect(s.pleat).toMatchObject({ cols: 40, rows: 10 });
	});

	it("an `ended` with no pleat unfreezes without creating one", () => {
		const s = applyWatchEvent(initialWatch(), ended(), NOW);
		expect(s).toMatchObject({ owned: false, chip: null, pleat: null });
	});
});

describe("captureBytes / dismissPleat", () => {
	it("captureBytes keeps only the tail beyond the cap", () => {
		let s = applyWatchEvent(initialWatch(), owned(), NOW);
		s = captureBytes(s, "x".repeat(WATCH_BYTE_BUFFER_CAP));
		s = captureBytes(s, "tail");
		expect(s.bytes).toHaveLength(WATCH_BYTE_BUFFER_CAP);
		expect(s.bytes.endsWith("xtail")).toBe(true);
	});

	it("captureBytes keeps chip and pleat references", () => {
		const s = applyWatchEvent(initialWatch(), owned(), NOW);
		const next = captureBytes(s, "x");
		expect(next.chip).toBe(s.chip);
		expect(next.pleat).toBe(s.pleat);
	});

	it("dismissPleat clears the pleat and its bytes", () => {
		let s = applyWatchEvent(initialWatch(), owned(), NOW);
		s = captureBytes(s, "x");
		s = applyWatchEvent(s, ended(), NOW);
		s = dismissPleat(s);
		expect(s.pleat).toBeNull();
		expect(s.bytes).toBe("");
	});
});

describe("routePending", () => {
	it("A: [WIDE, owned(was false), NARROW] from not owned → write, apply, capture", () => {
		const ev = owned();
		expect(routePending([out("WIDE"), evt(ev), out("NARROW")], false)).toEqual([
			{ kind: "write", data: "WIDE" },
			{ kind: "apply", ev },
			{ kind: "capture", data: "NARROW" },
		]);
	});

	it("B: [owned, NARROW, ended, WIDE2] → apply, capture, apply, write", () => {
		const a = owned();
		const b = ended();
		expect(
			routePending([evt(a), out("NARROW"), evt(b), out("WIDE2")], false),
		).toEqual([
			{ kind: "apply", ev: a },
			{ kind: "capture", data: "NARROW" },
			{ kind: "apply", ev: b },
			{ kind: "write", data: "WIDE2" },
		]);
	});

	it("C: [N0, same-watch owned(was true), N1] from owned → capture, apply, capture", () => {
		const ev = owned({ wasPhoneOwned: true });
		expect(routePending([out("N0"), evt(ev), out("N1")], true)).toEqual([
			{ kind: "capture", data: "N0" },
			{ kind: "apply", ev },
			{ kind: "capture", data: "N1" },
		]);
	});

	it("D: a lone chunk follows the initial ownership", () => {
		expect(routePending([out("X")], true)).toEqual([
			{ kind: "capture", data: "X" },
		]);
		expect(routePending([out("X")], false)).toEqual([
			{ kind: "write", data: "X" },
		]);
	});
});

describe("resolveBaseline", () => {
	it("an owned event with wasPhoneOwned:true → owned baseline from E's metadata, no bytes", () => {
		const ev = owned({ wasPhoneOwned: true, since: 1234 });
		const s = resolveBaseline({ kind: "event", ev }, NOW);
		expect(s.owned).toBe(true);
		expect(s.pleat?.from).toBe(1234);
		expect(s.bytes).toBe("");
	});

	it("an ended event (was owned, null geometry) → the owned state before the end, 40x10", () => {
		const ev = ended({ since: 1234 });
		const s = resolveBaseline({ kind: "event", ev }, NOW);
		expect(s.owned).toBe(true);
		expect(s.pleat).toEqual({ from: 1234, to: null, cols: 40, rows: 10 });
	});

	it("an event with wasPhoneOwned:false → not owned, no pleat", () => {
		const s = resolveBaseline({ kind: "event", ev: owned() }, NOW);
		expect(s.owned).toBe(false);
		expect(s.pleat).toBeNull();
	});

	it("a null seed → not owned; an owned seed → owned from the seed", () => {
		expect(resolveBaseline({ kind: "seed", seed: null }, NOW).owned).toBe(
			false,
		);
		const s = resolveBaseline(
			{ kind: "seed", seed: owned({ since: 777 }) },
			NOW,
		);
		expect(s.owned).toBe(true);
		expect(s.pleat?.from).toBe(777);
	});

	it("case C composed: baseline from E, then capture N0, apply E, capture N1 → bytes N0N1", () => {
		const e = owned({ wasPhoneOwned: true });
		const queue = [out("N0"), evt(e), out("N1")];
		const baseline = resolveBaseline({ kind: "event", ev: e }, NOW);
		const { state, written } = fold(
			baseline,
			routePending(queue, baseline.owned),
		);
		expect(written).toEqual([]);
		expect(state.owned).toBe(true);
		expect(state.bytes).toBe("N0N1");
		expect(state.pleat).toMatchObject({ from: 1000, to: null });
	});

	it("first event ends the watch, composed: [N0, ended(was true), WIDE] → N0 captured, then the pleat is closed with bytes N0, WIDE routed to write", () => {
		const e = ended();
		const queue = [out("N0"), evt(e), out("WIDE")];
		const baseline = resolveBaseline({ kind: "event", ev: e }, NOW);
		const routed = routePending(queue, baseline.owned);
		expect(routed).toEqual([
			{ kind: "capture", data: "N0" },
			{ kind: "apply", ev: e },
			{ kind: "write", data: "WIDE" },
		]);
		const { state, written } = fold(baseline, routed);
		expect(written).toEqual(["WIDE"]);
		expect(state.owned).toBe(false);
		expect(state.pleat?.to).not.toBeNull();
		expect(state.bytes).toBe("N0");
	});
});
