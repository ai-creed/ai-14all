import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CodexLimitBadges } from "../../../../src/features/telemetry/components/CodexLimitBadges";
import { formatResetClock } from "../../../../src/features/telemetry/logic/codex-alert-format";
import type { CodexBadge } from "../../../../src/features/telemetry/logic/codex-limit-alerts";

const nowMs = new Date(2026, 11, 3, 12, 0, 0).getTime();
const resetsAtMs = nowMs + 3 * 3_600_000;

function setup(badges: CodexBadge[]) {
	const handlers = {
		onAcknowledge: vi.fn(),
		onDismiss: vi.fn(),
		onOpenDetails: vi.fn(),
	};
	const view = render(
		<CodexLimitBadges badges={badges} nowMs={nowMs} {...handlers} />,
	);
	return { ...view, ...handlers };
}

describe("CodexLimitBadges", () => {
	it("renders no group for no badges, only an empty status region", () => {
		setup([]);
		expect(screen.queryByRole("group")).toBeNull();
		expect(screen.getByRole("status")).toHaveTextContent("");
	});

	it("announces new warning, limit and reset states, not age ticks or acks", () => {
		const props = {
			onAcknowledge: vi.fn(),
			onDismiss: vi.fn(),
			onOpenDetails: vi.fn(),
		};
		const at = (badges: CodexBadge[], now = nowMs) => (
			<CodexLimitBadges badges={badges} nowMs={now} {...props} />
		);
		const meta = `resets ${formatResetClock(resetsAtMs, "fiveHour")}`;
		const { rerender } = render(at([]));
		const status = screen.getByRole("status");
		expect(status).toHaveTextContent("");

		rerender(at([{ window: "fiveHour", kind: "warning", resetsAtMs }]));
		expect(status).toHaveTextContent(`CODEX 5H 80%, ${meta}`);

		const limit: CodexBadge = {
			window: "fiveHour",
			kind: "limit",
			resetsAtMs,
			acknowledged: false,
		};
		rerender(at([limit]));
		expect(status).toHaveTextContent(`CODEX 5H LIMIT, ${meta}`);
		rerender(at([{ ...limit, acknowledged: true }]));
		expect(status).toHaveTextContent(`CODEX 5H LIMIT, ${meta}`);

		const reset: CodexBadge = {
			window: "fiveHour",
			kind: "reset",
			resetAtMs: nowMs,
		};
		rerender(at([reset]));
		expect(status).toHaveTextContent("CODEX 5H reset");
		rerender(at([reset], nowMs + 12 * 60_000));
		expect(status).toHaveTextContent("CODEX 5H reset");
		expect(screen.getByRole("status")).toBe(status);

		rerender(at([]));
		expect(status).toHaveTextContent("");
	});

	it.each(["warning", "limit"] as const)(
		"announces a same-kind %s in a later window, not reset jitter",
		(kind) => {
			const props = {
				onAcknowledge: vi.fn(),
				onDismiss: vi.fn(),
				onOpenDetails: vi.fn(),
			};
			const badge = (at: number): CodexBadge =>
				kind === "warning"
					? { window: "fiveHour", kind, resetsAtMs: at }
					: { window: "fiveHour", kind, resetsAtMs: at, acknowledged: false };
			const view = (at: number) => (
				<CodexLimitBadges badges={[badge(at)]} nowMs={nowMs} {...props} />
			);
			const label = kind === "warning" ? "CODEX 5H 80%" : "CODEX 5H LIMIT";
			const text = (at: number) =>
				`${label}, resets ${formatResetClock(at, "fiveHour")}`;
			const { rerender } = render(view(resetsAtMs));
			const status = screen.getByRole("status");
			expect(status).toHaveTextContent(text(resetsAtMs));

			// Jitter within 10 minutes is the same window: no new announcement.
			rerender(view(resetsAtMs + 600_000));
			expect(status).toHaveTextContent(text(resetsAtMs));

			const later = resetsAtMs + 5 * 3_600_000;
			rerender(view(later));
			expect(screen.getByRole("status")).toBe(status);
			expect(status).toHaveTextContent(text(later));
		},
	);

	it.each(["warning", "limit"] as const)(
		"re-announces a weekly %s in the next week even when the words repeat",
		(kind) => {
			const props = {
				onAcknowledge: vi.fn(),
				onDismiss: vi.fn(),
				onOpenDetails: vi.fn(),
			};
			const badge = (at: number): CodexBadge =>
				kind === "warning"
					? { window: "weekly", kind, resetsAtMs: at }
					: { window: "weekly", kind, resetsAtMs: at, acknowledged: false };
			const view = (at: number) => (
				<CodexLimitBadges badges={[badge(at)]} nowMs={nowMs} {...props} />
			);
			const label = kind === "warning" ? "CODEX WEEK 80%" : "CODEX WEEK LIMIT";
			const text = `${label}, resets ${formatResetClock(resetsAtMs, "weekly")}`;
			const { rerender } = render(view(resetsAtMs));
			const status = screen.getByRole("status");
			const first = status.firstElementChild;
			expect(first).toHaveTextContent(text);

			// Jitter is the same event: the message node is left alone.
			rerender(view(resetsAtMs + 600_000));
			expect(status.firstElementChild).toBe(first);

			const nextWeek = resetsAtMs + 7 * 24 * 3_600_000;
			expect(formatResetClock(nextWeek, "weekly")).toBe(
				formatResetClock(resetsAtMs, "weekly"),
			);
			rerender(view(nextWeek));
			expect(screen.getByRole("status")).toBe(status);
			expect(status.firstElementChild).not.toBe(first);
			expect(first?.isConnected).toBe(false);
			expect(status).toHaveTextContent(text);
		},
	);

	it("warning badge: label, meta, dismiss", () => {
		const { onDismiss, onOpenDetails } = setup([
			{ window: "fiveHour", kind: "warning", resetsAtMs },
		]);
		expect(screen.getByText("CODEX 5H 80%")).toBeTruthy();
		expect(screen.getByText(/^resets /)).toBeTruthy();
		const btn = screen.getByRole("button", { name: "Dismiss CODEX 5H 80%" });
		expect(btn.getAttribute("title")).toBe("Dismiss");
		fireEvent.click(btn);
		expect(onDismiss).toHaveBeenCalledWith("fiveHour");
		expect(onOpenDetails).not.toHaveBeenCalled();
	});

	it("limit badge: acknowledge only, no dismiss", () => {
		const { container } = setup([
			{ window: "weekly", kind: "limit", resetsAtMs, acknowledged: false },
		]);
		expect(
			screen.getByRole("button", { name: "Acknowledge CODEX WEEK LIMIT" }),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Dismiss/ })).toBeNull();
		expect(
			container
				.querySelector(".usage-alert")
				?.classList.contains("usage-alert--danger"),
		).toBe(true);
	});

	it("reset badge shows relative age", () => {
		const { container } = setup([
			{ window: "fiveHour", kind: "reset", resetAtMs: nowMs - 12 * 60_000 },
		]);
		expect(screen.getByText("reset 12m ago")).toBeTruthy();
		expect(
			container
				.querySelector(".usage-alert")
				?.classList.contains("usage-alert--success"),
		).toBe(true);
		expect(
			screen.getByRole("button", { name: "Dismiss CODEX 5H reset" }),
		).toBeTruthy();
	});

	it("acknowledged limit keeps its action and gains the acked class", () => {
		const { container } = setup([
			{ window: "fiveHour", kind: "limit", resetsAtMs, acknowledged: true },
		]);
		expect(
			container
				.querySelector(".usage-alert")
				?.classList.contains("usage-alert--acked"),
		).toBe(true);
		expect(
			screen.getByRole("button", { name: "Acknowledge CODEX 5H LIMIT" }),
		).toBeTruthy();
	});

	it("body click opens details and performs the badge action", () => {
		const limit = setup([
			{ window: "fiveHour", kind: "limit", resetsAtMs, acknowledged: false },
		]);
		fireEvent.click(screen.getByText("CODEX 5H LIMIT"));
		expect(limit.onOpenDetails).toHaveBeenCalledTimes(1);
		expect(limit.onAcknowledge).toHaveBeenCalledWith("fiveHour");
		limit.unmount();

		const warn = setup([{ window: "weekly", kind: "warning", resetsAtMs }]);
		fireEvent.click(screen.getByText("CODEX WEEK 80%"));
		expect(warn.onOpenDetails).toHaveBeenCalledTimes(1);
		expect(warn.onDismiss).toHaveBeenCalledWith("weekly");
	});

	it("body button names label, meta and its side effect; title shows full copy", () => {
		setup([
			{ window: "fiveHour", kind: "limit", resetsAtMs, acknowledged: false },
		]);
		const meta = `resets ${formatResetClock(resetsAtMs, "fiveHour")}`;
		const body = screen.getByRole("button", {
			name: `CODEX 5H LIMIT, ${meta}. Open usage details and acknowledge`,
		});
		expect(body.getAttribute("title")).toBe(`CODEX 5H LIMIT · ${meta}`);
	});

	it("forwards rootRef to the group element", () => {
		const ref = { current: null as HTMLSpanElement | null };
		render(
			<CodexLimitBadges
				badges={[{ window: "weekly", kind: "warning", resetsAtMs }]}
				nowMs={nowMs}
				onAcknowledge={vi.fn()}
				onDismiss={vi.fn()}
				onOpenDetails={vi.fn()}
				rootRef={ref}
			/>,
		);
		expect(ref.current?.getAttribute("role")).toBe("group");
	});
});
