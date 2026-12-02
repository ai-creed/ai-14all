import { useEffect, useRef } from "react";
import type { RendererMemoryReport } from "../../../../../shared/models/memory-report.js";

/**
 * Pushes a renderer memory report once on enable and then every interval.
 * While `enabled` is false (capture off) nothing is read and no timer exists.
 */
export function useRendererMemoryReporter(
	getReport: () => RendererMemoryReport,
	enabled: boolean,
	intervalMs = 30_000,
): void {
	const getReportRef = useRef(getReport);
	getReportRef.current = getReport;

	useEffect(() => {
		if (!enabled) return undefined;
		const send = () => {
			try {
				const result = window.ai14all?.insights?.reportRendererMemory?.(
					getReportRef.current(),
				);
				void result?.catch(() => {});
			} catch {
				// best-effort: a failed sample must never break the timer
			}
		};
		send();
		const timer = setInterval(send, intervalMs);
		return () => clearInterval(timer);
	}, [enabled, intervalMs]);
}
