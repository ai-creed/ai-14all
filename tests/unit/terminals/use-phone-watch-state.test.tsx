import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type {
	PhoneWatchChipState,
	PhoneWatchPleatState,
} from "../../../src/features/terminals/logic/watch-routing";

type View = {
	chip: PhoneWatchChipState | null;
	pleat: PhoneWatchPleatState | null;
};

const store = vi.hoisted(() => {
	const views = new Map<string, View>();
	const bytes = new Map<string, string>();
	const listeners = new Map<string, Set<() => void>>();
	const empty: View = { chip: null, pleat: null };
	const notify = (id: string) => {
		for (const l of listeners.get(id) ?? []) l();
	};
	return {
		views,
		bytes,
		listeners,
		set(id: string, view: View) {
			views.set(id, view);
			notify(id);
		},
		registry: {
			getWatch: (id: string) => views.get(id) ?? empty,
			subscribeWatch: (id: string, l: () => void) => {
				const set = listeners.get(id) ?? new Set();
				set.add(l);
				listeners.set(id, set);
				return () => set.delete(l);
			},
			readPleatBytes: (id: string) => bytes.get(id) ?? "",
			dismissPleat: (id: string) => {
				bytes.delete(id);
				const current = views.get(id) ?? empty;
				views.set(id, { ...current, pleat: null });
				notify(id);
			},
		},
	};
});

vi.mock("../../../src/features/terminals/logic/terminal-registry", () => ({
	terminalRegistry: store.registry,
}));

import { usePhoneWatchState } from "../../../src/features/terminals/hooks/use-phone-watch-state";

const chip: PhoneWatchChipState = {
	label: "claude",
	provider: "claude",
	since: 1000,
	cols: 46,
	rows: 58,
};
const pleat: PhoneWatchPleatState = {
	from: 1000,
	to: null,
	cols: 46,
	rows: 58,
};

beforeEach(() => {
	store.views.clear();
	store.bytes.clear();
	store.listeners.clear();
});

describe("usePhoneWatchState (view over the terminal registry)", () => {
	it("reflects the registry's chip and pleat through subscribeWatch", () => {
		const { result } = renderHook(() => usePhoneWatchState("term-1"));
		expect(result.current.chip).toBeNull();
		expect(result.current.pleat).toBeNull();
		act(() => store.set("term-1", { chip, pleat }));
		expect(result.current.chip).toBe(chip);
		expect(result.current.pleat).toBe(pleat);
		act(() => store.set("term-1", { chip: null, pleat: { ...pleat, to: 5 } }));
		expect(result.current.chip).toBeNull();
		expect(result.current.pleat?.to).toBe(5);
	});

	it("ignores other sessions' state", () => {
		const { result } = renderHook(() => usePhoneWatchState("term-1"));
		act(() => store.set("other", { chip, pleat }));
		expect(result.current.chip).toBeNull();
	});

	it("readPleatBytes and dismissPleat delegate to the registry for this session", () => {
		store.bytes.set("term-1", "narrow");
		store.views.set("term-1", { chip: null, pleat: { ...pleat, to: 5 } });
		const { result } = renderHook(() => usePhoneWatchState("term-1"));
		expect(result.current.readPleatBytes()).toBe("narrow");
		act(() => result.current.dismissPleat());
		expect(result.current.pleat).toBeNull();
		expect(result.current.readPleatBytes()).toBe("");
	});

	it("unsubscribes on unmount", () => {
		const { unmount } = renderHook(() => usePhoneWatchState("term-1"));
		expect(store.listeners.get("term-1")?.size).toBe(1);
		unmount();
		expect(store.listeners.get("term-1")?.size).toBe(0);
	});

	it("returned functions are identity-stable across re-renders", () => {
		const { result, rerender } = renderHook(() => usePhoneWatchState("term-1"));
		const first = result.current;
		act(() => store.set("term-1", { chip, pleat }));
		rerender();
		expect(result.current.readPleatBytes).toBe(first.readPleatBytes);
		expect(result.current.dismissPleat).toBe(first.dismissPleat);
		expect(result.current).not.toHaveProperty("frozenRef");
		expect(result.current).not.toHaveProperty("captureWatchBytes");
	});
});
