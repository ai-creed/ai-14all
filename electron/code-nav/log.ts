/**
 * Opt-in diagnostics for the code-nav pipeline. Off unless AI14ALL_DEBUG is set
 * (the same switch the shell-event diagnostics use), so production stays quiet
 * and a stuck index can still be traced from a dev launch.
 */
export function codeNavLog(
	event: string,
	fields: Record<string, unknown> = {},
): void {
	if (!process.env.AI14ALL_DEBUG) return;
	console.info(`[code-nav] ${event}`, fields);
}
