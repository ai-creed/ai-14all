// App-memory-over-run chart (spec §9 item 2, prototype `#chart`). Plain SVG
// rather than Recharts: the prototype's geometry (stretched 1000×190 viewBox,
// hour-step typical band, HTML overlays for labels and marker glyphs) maps
// onto it directly, and every mark stays observable in jsdom.
//
// The SVG is non-uniformly scaled, so text never lives inside it: y labels,
// marker glyphs and the baseline label are HTML positioned by percentage.
import { useEffect, useRef, useState } from "react";
import type React from "react";
import type {
	InsightsMemoryFinding,
	InsightsMemoryPoint,
	InsightsMemoryRun,
} from "../../../../../shared/contracts/commands.js";
import type { MemoryRange } from "../hooks/use-memory-view-data.js";
import {
	formatBytes,
	pointQuality,
	seriesQuality,
	type MemoryTypicalEntry,
} from "../logic/memory-view-model.js";
import { fmt } from "../../widgets/format.js";

const W = 1000;
const H = 190;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MB = 1024 * 1024;
const GRID_STEPS_MB = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192];
const X_TICKS = 6;
// Two points whose wall-time gap outruns their awake-time gap by more than
// this span a suspend (the sampler's 90 s gap threshold).
const SUSPEND_GAP_MS = 90_000;

const RANGES: ReadonlyArray<{ value: MemoryRange; label: string }> = [
	{ value: "1h", label: "1h" },
	{ value: "24h", label: "24h" },
	{ value: "run", label: "whole run" },
];
const RANGE_PHRASE: Record<MemoryRange, string> = {
	"1h": "the last hour",
	"24h": "the last 24 hours",
	run: "this run",
};
const SEVERITY_GLYPH: Record<InsightsMemoryFinding["severity"], string> = {
	critical: "!",
	warning: "▲",
	notice: "◆",
};

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = [
	"jan",
	"feb",
	"mar",
	"apr",
	"may",
	"jun",
	"jul",
	"aug",
	"sep",
	"oct",
	"nov",
	"dec",
];

function hhmm(d: Date): string {
	return (
		String(d.getHours()).padStart(2, "0") +
		":" +
		String(d.getMinutes()).padStart(2, "0")
	);
}

/** "fri 14:02" */
function formatTime(ms: number): string {
	const d = new Date(ms);
	return `${DAYS[d.getDay()]} ${hhmm(d)}`;
}

/** "fri 27 nov 14:02" */
function formatLaunch(ms: number): string {
	const d = new Date(ms);
	return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${hhmm(d)}`;
}

/** "4d 10h" for a day or more, else "6h 09m" / "42m". */
function formatLength(ms: number): string {
	if (ms < DAY_MS) return fmt(ms);
	return `${Math.floor(ms / DAY_MS)}d ${Math.floor((ms % DAY_MS) / HOUR_MS)}h`;
}

function runLength(run: InsightsMemoryRun): number {
	if (run.end === "open") return Date.now() - run.launchedAt;
	return run.endedAt !== null ? run.endedAt - run.launchedAt : run.awakeMs;
}

function gridStep(maxBytes: number): number {
	const step = GRID_STEPS_MB.find((s) => s * MB * 4 >= maxBytes);
	return (step ?? GRID_STEPS_MB[GRID_STEPS_MB.length - 1]) * MB;
}

function linePath(
	points: InsightsMemoryPoint[],
	x: (ts: number) => number,
	y: (bytes: number) => number,
	pick: (p: InsightsMemoryPoint) => number,
): string {
	return points
		.map(
			(p, i) =>
				(i ? "L" : "M") + x(p.ts).toFixed(1) + " " + y(pick(p)).toFixed(1),
		)
		.join(" ");
}

/**
 * Wall-clock time at which the run's awake uptime reaches `awakeMs`, read from
 * the points' own awake uptime. Inside awake-continuous stretches it advances
 * linearly. Between two points that span a suspend (wall time outruns awake
 * time by more than a sample gap) a band `start` snaps to the resume point and
 * a band `end` to the pre-suspend point, so no band covers the sleep.
 */
function awakeToWall(
	points: InsightsMemoryPoint[],
	awakeMs: number,
	edge: "start" | "end",
): number {
	const first = points[0];
	if (awakeMs <= first.awakeMs) return first.ts - (first.awakeMs - awakeMs);
	for (let i = 1; i < points.length; i++) {
		const prev = points[i - 1];
		const cur = points[i];
		if (cur.awakeMs < awakeMs) continue;
		const dAwake = cur.awakeMs - prev.awakeMs;
		const dWall = cur.ts - prev.ts;
		if (dWall - dAwake > SUSPEND_GAP_MS || dAwake <= 0) {
			return edge === "start" ? cur.ts : prev.ts;
		}
		return prev.ts + ((awakeMs - prev.awakeMs) / dAwake) * dWall;
	}
	const last = points[points.length - 1];
	return last.ts + (awakeMs - last.awakeMs);
}

function nearestIndex(points: InsightsMemoryPoint[], ts: number): number {
	let best = 0;
	for (let i = 1; i < points.length; i++) {
		if (Math.abs(points[i].ts - ts) < Math.abs(points[best].ts - ts)) best = i;
	}
	return best;
}

export interface MemoryRunChartProps {
	points: InsightsMemoryPoint[];
	typical: MemoryTypicalEntry[];
	findings: InsightsMemoryFinding[];
	baselineBytes: number;
	range: MemoryRange;
	onRange: (range: MemoryRange) => void;
	runs: InsightsMemoryRun[];
	runId: string | null;
	onRun: (runId: string) => void;
}

export function MemoryRunChart({
	points,
	typical,
	findings,
	baselineBytes,
	range,
	onRange,
	runs,
	runId,
	onRun,
}: MemoryRunChartProps): React.ReactElement {
	const run = runs.find((r) => r.appRunId === runId) ?? null;
	return (
		<div className="idb-cell" data-zone="memory-run">
			<div className="idb-cell-h">
				<span className="k">
					{points.length > 0
						? `app memory · ${seriesQuality(points)}`
						: "app memory"}
				</span>
				<span className="idb-legend">
					<span>
						<span className="sw sw--total" />
						app total
					</span>
					<span>
						<span className="sw sw--term" />
						terminals (est.)
					</span>
					<span>
						<span className="sw sw--band" />
						your typical
					</span>
					<span>
						<span className="sw sw--base" />
						electron baseline
					</span>
				</span>
				<span className="spacer" />
				<RunPicker runs={runs} run={run} onRun={onRun} />
				<div className="idb-seg">
					{RANGES.map((r) => (
						<button
							key={r.value}
							type="button"
							className={range === r.value ? "on" : ""}
							aria-pressed={range === r.value}
							onClick={() => onRange(r.value)}
						>
							{r.label}
						</button>
					))}
				</div>
			</div>
			{points.length === 0 ? (
				<div className="mem-none">no memory samples yet</div>
			) : (
				<ChartPlot
					points={points}
					typical={typical}
					findings={findings}
					baselineBytes={baselineBytes}
					range={range}
					run={run}
				/>
			)}
		</div>
	);
}

function ChartPlot({
	points,
	typical,
	findings,
	baselineBytes,
	range,
	run,
}: {
	points: InsightsMemoryPoint[];
	typical: MemoryTypicalEntry[];
	findings: InsightsMemoryFinding[];
	baselineBytes: number;
	range: MemoryRange;
	run: InsightsMemoryRun | null;
}): React.ReactElement {
	const svgRef = useRef<SVGSVGElement>(null);
	const [hover, setHover] = useState<number | null>(null);
	const hoverIdx = hover !== null && hover < points.length ? hover : null;

	const t0 = points[0].ts;
	const t1 = Math.max(points[points.length - 1].ts, t0 + 1);
	const x = (ts: number) => ((ts - t0) / (t1 - t0)) * W;

	// Typical bands are keyed by awake uptime hour: each spans the wall-clock
	// stretch where the run's awake uptime is within that hour.
	const bands = typical.flatMap((entry) => {
		if (!entry) return [];
		const start = Math.max(
			awakeToWall(points, entry.hour * HOUR_MS, "start"),
			t0,
		);
		const end = Math.min(
			awakeToWall(points, (entry.hour + 1) * HOUR_MS, "end"),
			t1,
		);
		return start < end ? [{ ...entry, start, end }] : [];
	});

	const peak = Math.max(...points.map((p) => p.totalMax ?? p.total));
	const step = gridStep(
		Math.max(peak, baselineBytes, ...bands.map((b) => b.p75)),
	);
	const yMax = step * 4;
	const y = (bytes: number) => H - (bytes / yMax) * H;
	const pct = (bytes: number) => (1 - bytes / yMax) * 100;

	const markers = findings
		.filter((f) => f.firstSeen >= t0)
		.map((f) => ({ f, left: (Math.min(x(f.firstSeen), W) / W) * 100 }));

	const last = points[points.length - 1];
	const label =
		`App memory (${seriesQuality(points)}) over ${RANGE_PHRASE[range]}: now ${formatBytes(last.total)}, ` +
		`peak ${formatBytes(peak)}, terminals est. ${formatBytes(last.terminalsEst)}, ` +
		`electron baseline ${formatBytes(baselineBytes)}, ` +
		`${markers.length} ${markers.length === 1 ? "finding" : "findings"} in view`;

	const onMouseMove = (e: React.MouseEvent) => {
		const rect = svgRef.current?.getBoundingClientRect();
		if (!rect || rect.width === 0) return;
		const fx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
		setHover(nearestIndex(points, t0 + fx * (t1 - t0)));
	};
	const onKeyDown = (e: React.KeyboardEvent) => {
		const cur = hoverIdx ?? points.length - 1;
		const next =
			e.key === "ArrowLeft"
				? Math.max(0, cur - 1)
				: e.key === "ArrowRight"
					? Math.min(points.length - 1, cur + 1)
					: e.key === "Home"
						? 0
						: e.key === "End"
							? points.length - 1
							: null;
		if (next === null) return;
		e.preventDefault();
		setHover(next);
	};

	const hovered = hoverIdx !== null ? points[hoverIdx] : null;
	const hoveredX = hovered ? x(hovered.ts) : 0;
	const hoveredBand = hovered
		? (typical.find(
				(entry) => entry?.hour === Math.floor(hovered.awakeMs / HOUR_MS),
			) ?? null)
		: null;

	return (
		<>
			{/* Focusable so the arrow keys can drive the crosshair tooltip; the
			    focus target carries the chart summary as its accessible name. */}
			<div
				className="mem-chart-wrap"
				role="group"
				aria-label={label}
				tabIndex={0}
				onMouseMove={onMouseMove}
				onMouseLeave={() => setHover(null)}
				onKeyDown={onKeyDown}
				onBlur={() => setHover(null)}
			>
				<svg
					ref={svgRef}
					className="mem-chart"
					viewBox={`0 0 ${W} ${H}`}
					preserveAspectRatio="none"
					aria-hidden="true"
				>
					{[1, 2, 3, 4].map((k) => (
						<line
							key={k}
							className="grid-line"
							x1={0}
							x2={W}
							y1={y(k * step)}
							y2={y(k * step)}
							vectorEffect="non-scaling-stroke"
						/>
					))}
					{bands.map((b) => (
						<rect
							key={b.hour}
							className="band"
							x={x(b.start)}
							width={x(b.end) - x(b.start)}
							y={y(b.p75)}
							height={y(b.p25) - y(b.p75)}
						/>
					))}
					{baselineBytes > 0 && (
						<line
							className="baseline"
							x1={0}
							x2={W}
							y1={y(baselineBytes)}
							y2={y(baselineBytes)}
							vectorEffect="non-scaling-stroke"
						/>
					)}
					<path
						className="term"
						d={linePath(points, x, y, (p) => p.terminalsEst)}
						vectorEffect="non-scaling-stroke"
					/>
					<path
						className="total"
						d={linePath(points, x, y, (p) => p.total)}
						vectorEffect="non-scaling-stroke"
					/>
					{markers.map(({ f, left }) => (
						<line
							key={f.findingId}
							className={`marker is-${f.severity}`}
							x1={(left / 100) * W}
							x2={(left / 100) * W}
							y1={0}
							y2={H}
							vectorEffect="non-scaling-stroke"
						/>
					))}
					{hovered && (
						<line
							className="xhair is-on"
							x1={hoveredX}
							x2={hoveredX}
							y1={0}
							y2={H}
							vectorEffect="non-scaling-stroke"
						/>
					)}
				</svg>
				{[1, 2, 3].map((k) => (
					<span
						key={k}
						className="ylab"
						aria-hidden="true"
						style={{ top: `${pct(k * step)}%` }}
					>
						{formatBytes(k * step)}
					</span>
				))}
				{baselineBytes > 0 && (
					<span
						className="mem-base-label"
						style={{ top: `${pct(baselineBytes)}%` }}
					>
						electron baseline
					</span>
				)}
				{markers.map(({ f, left }) => (
					<span
						key={f.findingId}
						className={`mk is-${f.severity}`}
						style={{ left: `${left}%` }}
						title={`${f.severity} · ${f.rule}`}
						aria-hidden="true"
					>
						{SEVERITY_GLYPH[f.severity]}
					</span>
				))}
				{hovered && (
					<div
						className="mem-tip is-on"
						style={{
							left: `${(hoveredX / W) * 100}%`,
							transform:
								hoveredX > W * 0.6
									? "translateX(calc(-100% - 8px))"
									: "translateX(8px)",
						}}
					>
						{formatTime(hovered.ts)}
						<br />
						<span className="k">app total · {pointQuality(hovered)}</span>{" "}
						{formatBytes(hovered.total)}
						<br />
						<span className="k">terminals est.</span>{" "}
						{formatBytes(hovered.terminalsEst)}
						{hoveredBand && (
							<>
								<br />
								<span className="k">typical</span>{" "}
								{formatBytes(hoveredBand.p25)}–{formatBytes(hoveredBand.p75)}
							</>
						)}
					</div>
				)}
			</div>
			<div className="idb-labels is-sparse" aria-hidden="true">
				{Array.from({ length: X_TICKS }, (_, k) => {
					const ts = t0 + ((t1 - t0) * k) / (X_TICKS - 1);
					const isNow = k === X_TICKS - 1 && run?.end === "open";
					const text = isNow
						? "now"
						: (k === 0 && range === "run" ? "launch · " : "") + formatTime(ts);
					return (
						<span
							key={k}
							className={isNow ? "idb-label is-today" : "idb-label"}
						>
							{text}
						</span>
					);
				})}
			</div>
		</>
	);
}

function RunPicker({
	runs,
	run,
	onRun,
}: {
	runs: InsightsMemoryRun[];
	run: InsightsMemoryRun | null;
	onRun: (runId: string) => void;
}): React.ReactElement | null {
	const [open, setOpen] = useState(false);
	const rootRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!open) return;
		const close = (e: PointerEvent) => {
			if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
		};
		document.addEventListener("pointerdown", close);
		return () => document.removeEventListener("pointerdown", close);
	}, [open]);

	if (runs.length === 0) return null;

	const triggerText = run
		? run.end === "open"
			? `this run · since ${formatTime(run.launchedAt)} · ${formatLength(runLength(run))}`
			: `${formatLaunch(run.launchedAt)} · ${formatLength(runLength(run))}`
		: "pick a run";

	return (
		<div
			ref={rootRef}
			className={open ? "mem-run open" : "mem-run"}
			onKeyDown={(e) => {
				if (e.key === "Escape") setOpen(false);
			}}
		>
			<button
				type="button"
				className="idb-act"
				aria-haspopup="listbox"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
			>
				{triggerText} <span aria-hidden="true">▾</span>
			</button>
			{open && (
				<div className="mem-runlist" role="listbox" aria-label="runs">
					<div className="hd" aria-hidden="true">
						<span>launched</span>
						<span>length</span>
						<span>peak</span>
						<span>findings</span>
					</div>
					{runs.map((r) => {
						const { critical, warning, notice } = r.findings;
						const count = critical + warning + notice;
						const selected = r.appRunId === run?.appRunId;
						return (
							<button
								key={r.appRunId}
								type="button"
								role="option"
								aria-selected={selected}
								className={selected ? "on" : ""}
								onClick={() => {
									onRun(r.appRunId);
									setOpen(false);
								}}
							>
								<span>
									{r.end === "open" ? "this run · " : ""}
									{formatLaunch(r.launchedAt)}
								</span>
								<span>{formatLength(runLength(r))}</span>
								<span>{formatBytes(r.peakTotal)}</span>
								<span className={critical + warning > 0 ? "w" : undefined}>
									{count}
								</span>
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}
