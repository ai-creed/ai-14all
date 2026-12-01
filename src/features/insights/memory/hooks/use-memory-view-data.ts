import { useCallback, useEffect, useState } from "react";
import type {
	InsightsMemoryFinding,
	InsightsMemoryPoint,
	InsightsMemoryRun,
	InsightsMemoryTerminalRow,
} from "../../../../../shared/contracts/commands.js";
import type { MemoryTypicalEntry } from "../logic/memory-view-model.js";
import { useMemoryStatus } from "./use-memory-status.js";

export type MemoryRange = "1h" | "24h" | "run";
export type MemoryViewStatus = "loading" | "live" | "empty" | "off" | "error";

const REFRESH_MS = 30_000;
const HOUR_MS = 3_600_000;

interface Loaded {
	status: Exclude<MemoryViewStatus, "off"> | "ready";
	runs: InsightsMemoryRun[];
	runId: string | null;
	points: InsightsMemoryPoint[];
	terminals: InsightsMemoryTerminalRow[];
	findings: InsightsMemoryFinding[];
	typical: MemoryTypicalEntry[];
}

const INITIAL: Loaded = {
	status: "loading",
	runs: [],
	runId: null,
	points: [],
	terminals: [],
	findings: [],
	typical: [],
};

export interface MemoryViewData {
	status: MemoryViewStatus;
	runs: InsightsMemoryRun[];
	runId: string | null;
	setRunId: (runId: string) => void;
	range: MemoryRange;
	setRange: (range: MemoryRange) => void;
	points: InsightsMemoryPoint[];
	terminals: InsightsMemoryTerminalRow[];
	findings: InsightsMemoryFinding[];
	typical: MemoryTypicalEntry[];
	ack: (findingId: string) => Promise<boolean>;
	captureOn: boolean;
}

export function useMemoryViewData(): MemoryViewData {
	const snapshot = useMemoryStatus();
	const captureOn = snapshot?.captureOn !== false;
	const [selectedRunId, setRunId] = useState<string | null>(null);
	const [range, setRange] = useState<MemoryRange>("run");
	const [tick, setTick] = useState(0);
	const [loaded, setLoaded] = useState<Loaded>(INITIAL);

	useEffect(() => {
		const id = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
		return () => clearInterval(id);
	}, []);

	useEffect(() => {
		const memory = window.ai14all?.insights?.memory;
		if (!memory) {
			setLoaded({ ...INITIAL, status: "error" });
			return undefined;
		}
		let cancelled = false;
		void (async () => {
			try {
				const runsRes = await memory.runs();
				if (cancelled) return;
				if (!runsRes.ok) {
					setLoaded((prev) => ({ ...prev, status: "error" }));
					return;
				}
				const runs = runsRes.data;
				const runId = selectedRunId ?? runs[0]?.appRunId ?? null;
				if (!runId) {
					setLoaded({ ...INITIAL, status: "empty", runs });
					return;
				}
				const run = runs.find((r) => r.appRunId === runId);
				const hours = Array.from(
					{ length: Math.ceil((run?.awakeMs ?? 0) / HOUR_MS) + 1 },
					(_, i) => i,
				);
				const [series, findings, typical] = await Promise.all([
					memory.series(runId, range),
					memory.findings(runId),
					memory.typical(runId, hours),
				]);
				if (cancelled) return;
				if (!series.ok) {
					setLoaded((prev) => ({ ...prev, status: "error", runs, runId }));
					return;
				}
				setLoaded({
					status: series.data.points.length === 0 ? "empty" : "ready",
					runs,
					runId,
					points: series.data.points,
					terminals: series.data.terminals,
					findings: findings.ok ? findings.data : [],
					typical: typical.ok ? typical.data : [],
				});
			} catch {
				if (!cancelled) setLoaded((prev) => ({ ...prev, status: "error" }));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [selectedRunId, range, captureOn, tick]);

	const ack = useCallback(
		async (findingId: string): Promise<boolean> => {
			const memory = window.ai14all?.insights?.memory;
			if (!captureOn || !memory) return false;
			const res = await memory.ack(findingId);
			if (res.ok) setTick((n) => n + 1);
			return res.ok;
		},
		[captureOn],
	);

	const status: MemoryViewStatus =
		loaded.status === "loading" || loaded.status === "error"
			? loaded.status
			: !captureOn
				? "off"
				: loaded.status === "ready"
					? "live"
					: "empty";

	return {
		status,
		runs: loaded.runs,
		runId: loaded.runId,
		setRunId,
		range,
		setRange,
		points: loaded.points,
		terminals: loaded.terminals,
		findings: loaded.findings,
		typical: loaded.typical,
		ack,
		captureOn,
	};
}
