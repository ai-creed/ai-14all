import { useCallback, useSyncExternalStore } from "react";
import { terminalRegistry } from "../logic/terminal-registry";
import type {
	PhoneWatchChipState,
	PhoneWatchPleatState,
} from "../logic/watch-routing";

export type {
	PhoneWatchChipState,
	PhoneWatchPleatState,
} from "../logic/watch-routing";

export type UsePhoneWatchState = {
	chip: PhoneWatchChipState | null; // non-null exactly while frozen
	pleat: PhoneWatchPleatState | null;
	readPleatBytes: () => string; // identity-stable per session
	dismissPleat: () => void; // identity-stable per session
};

/**
 * A view over the registry's per-session R2 watch state. The registry owns
 * the freeze, the capture buffer, the chip and the pleat, so they survive a
 * pane remount and keep tracking a watch that starts while the pane is
 * unmounted.
 */
export function usePhoneWatchState(sessionId: string): UsePhoneWatchState {
	const subscribe = useCallback(
		(onChange: () => void) =>
			terminalRegistry.subscribeWatch(sessionId, onChange),
		[sessionId],
	);
	const getSnapshot = useCallback(
		() => terminalRegistry.getWatch(sessionId),
		[sessionId],
	);
	const { chip, pleat } = useSyncExternalStore(subscribe, getSnapshot);

	const readPleatBytes = useCallback(
		() => terminalRegistry.readPleatBytes(sessionId),
		[sessionId],
	);
	const dismissPleat = useCallback(
		() => terminalRegistry.dismissPleat(sessionId),
		[sessionId],
	);

	return { chip, pleat, readPleatBytes, dismissPleat };
}
