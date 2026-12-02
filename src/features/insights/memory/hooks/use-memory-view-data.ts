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
const MAX_TYPICAL_HOURS = 48;

interface Loaded {
	status: Exclude<MemoryViewStatus, "off"> | "ready";
	runs: InsightsMemoryRun[];
	runId: string | null;
	points: InsightsMemoryPoint[];
	terminals: InsightsMemoryTerminalRow[];
	findings: InsightsMemoryFinding[];
	findingsAvailable: boolean;
	typical: MemoryTypicalEntry[];
	typicalAvailable: boolean;
	baselineBytes: number;
	runGrowth: RunGrowth;
}

export type RunGrowth = { terminals: number; notAttributed: number };

const NO_GROWTH: RunGrowth = { terminals: 0, notAttributed: 0 };

const INITIAL: Loaded = {
	status: "loading",
	runs: [],
	runId: null,
	points: [],
	terminals: [],
	findings: [],
	findingsAvailable: true,
	typical: [],
	typicalAvailable: true,
	baselineBytes: 0,
	runGrowth: NO_GROWTH,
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
	/**
	 * False when the last findings read failed: `findings` then holds the
	 * run's last known list (or none), never a claim that checks pass.
	 */
	findingsAvailable: boolean;
	typical: MemoryTypicalEntry[];
	/** False when the typical read failed, unlike a run with no baseline yet. */
	typicalAvailable: boolean;
	/** Reference line for an empty Electron app, from the series read (0 until loaded). */
	baselineBytes: number;
	/** First-to-latest growth over the whole selected run, whatever the range. */
	runGrowth: RunGrowth;
	ack: (findingId: string) => Promise<boolean>;
	captureOn: boolean;
}

export function useMemoryViewData(): MemoryViewData {
	const snapshot = useMemoryStatus();
	const snapshotKnown = snapshot !== null;
	const captureOn = snapshot?.captureOn === true;
	const [selectedRunId, setRunId] = useState<string | null>(null);
	const [range, setRange] = useState<MemoryRange>("run");
	const [tick, setTick] = useState(0);
	const [loaded, setLoaded] = useState<Loaded>(INITIAL);

	useEffect(() => {
		const id = setInterval(() => setTick((n) => n + 1), REFRESH_MS);
		return () => clearInterval(id);
	}, []);

	useEffect(() => {
		if (!snapshotKnown) return undefined;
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
				const selectionValid =
					selectedRunId !== null &&
					runs.some((r) => r.appRunId === selectedRunId);
				const runId = selectionValid
					? selectedRunId
					: (runs[0]?.appRunId ?? null);
				if (!runId) {
					setLoaded({ ...INITIAL, status: "empty", runs });
					return;
				}
				const run = runs.find((r) => r.appRunId === runId);
				// The IPC caps a typical request at 48 hours: ask for the newest ones.
				const lastHour = Math.ceil((run?.awakeMs ?? 0) / HOUR_MS);
				const firstHour = Math.max(0, lastHour - (MAX_TYPICAL_HOURS - 1));
				const hours = Array.from(
					{ length: lastHour - firstHour + 1 },
					(_, i) => firstHour + i,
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
				setLoaded((prev) => ({
					status: series.data.points.length === 0 ? "empty" : "ready",
					runs,
					runId,
					points: series.data.points,
					terminals: series.data.terminals,
					findings: findings.ok
						? findings.data
						: prev.runId === runId
							? prev.findings
							: [],
					findingsAvailable: findings.ok,
					typical: typical.ok ? typical.data : [],
					typicalAvailable: typical.ok,
					baselineBytes: series.data.baselineBytes,
					runGrowth: series.data.runGrowth,
				}));
			} catch {
				if (!cancelled) setLoaded((prev) => ({ ...prev, status: "error" }));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [snapshotKnown, selectedRunId, range, captureOn, tick]);

	const ack = useCallback(
		async (findingId: string): Promise<boolean> => {
			const memory = window.ai14all?.insights?.memory;
			if (!captureOn || !memory) return false;
			try {
				const res = await memory.ack(findingId);
				if (res.ok) setTick((n) => n + 1);
				return res.ok;
			} catch {
				return false;
			}
		},
		[captureOn],
	);

	const status: MemoryViewStatus = !snapshotKnown
		? "loading"
		: loaded.status === "loading" || loaded.status === "error"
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
		findingsAvailable: loaded.findingsAvailable,
		typical: loaded.typical,
		typicalAvailable: loaded.typicalAvailable,
		baselineBytes: loaded.baselineBytes,
		runGrowth: loaded.runGrowth,
		ack,
		captureOn,
	};
}
