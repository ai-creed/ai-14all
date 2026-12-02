// Per-process small multiples (spec §9 item 4, prototype `#procs`): one cell
// per process series — footprint, plus the JS heap line where the process has
// one. Each header carries the latest point's `measured` / `approximate` tag;
// the renderer cell is dimmed and tagged `stale` when the latest renderer part
// is older than the staleness limit.
import type React from "react";
import type {
	InsightsMemoryPoint,
	InsightsMemorySeriesKey,
} from "../../../../../shared/contracts/commands.js";
import { formatBytes } from "../logic/memory-view-model.js";

const W = 1000;
const H = 70;

interface ProcessSpec {
	key: InsightsMemorySeriesKey;
	name: string;
	heapKey: InsightsMemorySeriesKey | null;
	optional?: boolean;
}

const PROCESSES: ReadonlyArray<ProcessSpec> = [
	{ key: "main", name: "main", heapKey: "mainHeap" },
	{ key: "renderer", name: "renderer", heapKey: "rendererHeap" },
	{ key: "gpu", name: "gpu", heapKey: null },
	{ key: "helpers", name: "helpers", heapKey: null },
	{
		key: "insightsWindow",
		name: "insights window",
		heapKey: null,
		optional: true,
	},
];

type Values = Array<number | null>;

function pick(points: InsightsMemoryPoint[], key: InsightsMemorySeriesKey) {
	return points.map((p) => p.series[key]?.bytes ?? null);
}

/** Path through the non-null values; a null breaks the line. */
function linePath(values: Values, yMax: number): string {
	const n = values.length;
	let d = "";
	let pen = false;
	values.forEach((v, i) => {
		if (v === null) {
			pen = false;
			return;
		}
		const x = n > 1 ? (i / (n - 1)) * W : W / 2;
		const y = H - (v / yMax) * H;
		d += `${pen ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)} `;
		pen = true;
	});
	return d.trim();
}

function latestNonNull(values: Values): number | null {
	for (let i = values.length - 1; i >= 0; i--) {
		if (values[i] !== null) return values[i];
	}
	return null;
}

export function MemoryProcesses({
	points,
}: {
	points: InsightsMemoryPoint[];
}): React.ReactElement | null {
	const last = points[points.length - 1];
	if (!last) return null;

	const cells = PROCESSES.filter(
		(p) => !p.optional || points.some((pt) => pt.series[p.key] !== null),
	).map((p) => ({
		spec: p,
		footprint: pick(points, p.key),
		heap: p.heapKey ? pick(points, p.heapKey) : null,
		tag: last.series[p.key]?.label ?? null,
		stale: p.key === "renderer" && last.rendererStale,
	}));
	const yMax = Math.max(
		1,
		...cells
			.flatMap((c) => [...c.footprint, ...(c.heap ?? [])])
			.map((v) => v ?? 0),
	);
	const grid = [0.5, 1].map((f) => H - f * H);

	return (
		<div className="mem-procs" data-zone="memory-processes">
			{cells.map(({ spec, footprint, heap, tag, stale }) => {
				const fpNow = latestNonNull(footprint);
				const heapNow = heap ? latestNonNull(heap) : null;
				const hasHeap = heap !== null && heap.some((v) => v !== null);
				return (
					<div key={spec.key} className={`idb-cell${stale ? " is-stale" : ""}`}>
						<div className="idb-cell-h">
							<span className="k">
								{spec.name} · {tag ?? "no sample"}
							</span>
							{stale && <span className="mem-tag is-stale">stale</span>}
							<span className="idb-legend">
								<span>
									<span className="sw sw--total" />
									footprint
								</span>
								{hasHeap && (
									<span>
										<span className="sw sw--heap" />
										js heap
									</span>
								)}
							</span>
						</div>
						<div className="mem-pv">
							{fpNow === null ? "—" : formatBytes(fpNow)}
						</div>
						<div className="mem-ps">
							{hasHeap && heapNow !== null
								? `heap ${formatBytes(heapNow)}`
								: "no JS heap"}
						</div>
						<svg
							className="mem-mini"
							viewBox={`0 0 ${W} ${H}`}
							preserveAspectRatio="none"
							role="img"
							aria-label={`${spec.name} memory over this run`}
						>
							{grid.map((y) => (
								<line
									key={y}
									className="grid-line"
									x1={0}
									x2={W}
									y1={y}
									y2={y}
									vectorEffect="non-scaling-stroke"
								/>
							))}
							{hasHeap && heap && (
								<path
									className="heap"
									d={linePath(heap, yMax)}
									vectorEffect="non-scaling-stroke"
								/>
							)}
							<path
								className="fp"
								d={linePath(footprint, yMax)}
								vectorEffect="non-scaling-stroke"
							/>
						</svg>
					</div>
				);
			})}
		</div>
	);
}
