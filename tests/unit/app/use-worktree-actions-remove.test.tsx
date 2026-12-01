import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

vi.mock("../../../src/lib/desktop-client", () => ({ repository: {} }));

import { useWorktreeActions } from "../../../src/app/hooks/use-worktree-actions";

function makeOptions() {
	const removeSession = vi.fn();
	const stopSession = vi.fn().mockResolvedValue(undefined);
	const dispatch = vi.fn();
	const options = {
		workspaceStateRef: {
			current: {
				sessionsByWorktreeId: {
					wt1: {
						processSessionIds: ["slotted"],
						floatingShellIds: ["floating"],
					},
				},
				processSessionsById: {
					slotted: { terminalSessionId: "term-slotted", status: "exited" },
					floating: { terminalSessionId: "term-floating", status: "exited" },
				},
			},
		},
		dispatch,
		stopSession,
		removeSession,
		forgetDefaultShellEnsuredForWorktree: vi.fn(),
	} as unknown as Parameters<typeof useWorktreeActions>[0];
	return { options, removeSession, stopSession, dispatch };
}

describe("useWorktreeActions.closeProcessesForWorktree", () => {
	it("releases slotted and floating terminal sessions of the removed worktree", async () => {
		const { options, removeSession, dispatch } = makeOptions();
		const { result } = renderHook(() => useWorktreeActions(options));
		await act(async () => {
			await result.current.closeProcessesForWorktree("wt1");
		});
		expect(removeSession).toHaveBeenCalledWith("term-slotted");
		expect(removeSession).toHaveBeenCalledWith("term-floating");
		expect(removeSession).toHaveBeenCalledTimes(2);
		expect(dispatch).toHaveBeenCalledWith({
			type: "session/closeProcess",
			worktreeId: "wt1",
			processId: "slotted",
		});
		expect(dispatch).toHaveBeenCalledWith({
			type: "session/closeFloatingShell",
			worktreeId: "wt1",
			processId: "floating",
		});
	});

	it("still releases the floating shell when stopping it fails", async () => {
		const { options, removeSession, stopSession } = makeOptions();
		stopSession.mockRejectedValue(new Error("already exited"));
		const { result } = renderHook(() => useWorktreeActions(options));
		await act(async () => {
			await result.current.closeProcessesForWorktree("wt1");
		});
		expect(removeSession).toHaveBeenCalledWith("term-floating");
	});
});
