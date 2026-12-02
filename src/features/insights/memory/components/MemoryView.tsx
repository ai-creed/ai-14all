// Dashboard memory view (spec §9, prototype `#mem-body`): stat tiles, the
// app-memory-over-run chart, the findings list, per-process small multiples
// and the terminals table, plus the loading / empty / capture-off / error
// states. As in InsightsDashboard, the states are conditionally rendered so
// the copy of an inactive state is absent from the DOM; the root carries
// `state-<status>` for CSS parity with the prototype's `.state-*` selectors.
import type React from "react";
import type {
	InsightsMemoryPoint,
	InsightsMemoryRun,
} from "../../../../../shared/contracts/commands.js";
import type { WorkspaceIndex } from "../../workspaceRows.js";
import {
	useMemoryViewData,
	type MemoryViewData,
} from "../hooks/use-memory-view-data.js";
import {
	buildMemoryTiles,
	buildTerminalTable,
	formatBytes,
	pointQuality,
	type MemoryTiles,
} from "../logic/memory-view-model.js";
import { MemoryFindings } from "./MemoryFindings.js";
import { MemoryProcesses } from "./MemoryProcesses.js";
import { MemoryRunChart } from "./MemoryRunChart.js";
import { MemoryTerminalTable } from "./MemoryTerminalTable.js";

function signed(bytes: number): string {
	return (bytes < 0 ? "−" : "+") + formatBytes(Math.abs(bytes));
}

function Tiles({
	tiles,
	peakBytes,
	stale,
	label,
	findingsAvailable,
	typicalAvailable,
	findingsKnown,
}: {
	tiles: MemoryTiles;
	peakBytes: number;
	stale: boolean;
	label: "measured" | "approximate";
	findingsAvailable: boolean;
	typicalAvailable: boolean;
	/** The run has a last known findings list (open or not) to show. */
	findingsKnown: boolean;
}): React.ReactElement {
	const { typical, findings } = tiles;
	const above = typical !== null && tiles.nowBytes > typical.p75;
	const findingsTotal = findings.critical + findings.warning + findings.notice;
	const parts = [
		findings.critical > 0 ? (
			<span key="c" className="bad">
				{findings.critical} critical
			</span>
		) : null,
		findings.warning > 0 ? (
			<span key="w" className="warn">
				{findings.warning} warning
			</span>
		) : null,
		findings.notice > 0 ? <span key="n">{findings.notice} notice</span> : null,
	].filter((p) => p !== null);
	return (
		<div className="idb-stats idb-stats--mem">
			<div className={`idb-stat${stale ? " is-stale" : ""}`}>
				<div className="k">
					app memory now · {label}
					{stale && <span className="mem-tag is-stale">stale</span>}
				</div>
				<div className="v">{formatBytes(tiles.nowBytes)}</div>
				<div className="s">
					peak {formatBytes(peakBytes)} ·{" "}
					{typical === null ? (
						typicalAvailable ? (
							"no typical range yet"
						) : (
							"typical range unavailable"
						)
					) : (
						<>
							<span className={above ? "warn" : "ok"}>
								{above ? "above typical" : "within typical"}
							</span>{" "}
							{formatBytes(typical.p25)}–{formatBytes(typical.p75)}
						</>
					)}
				</div>
			</div>
			<div className="idb-stat">
				<div className="k">terminals · est.</div>
				<div className="v">{formatBytes(tiles.terminals.bytes)}</div>
				<div className="s">
					{tiles.terminals.count} held ·{" "}
					{Math.round(tiles.terminals.share * 100)}% of app
				</div>
			</div>
			<div className="idb-stat">
				<div className="k">growth this run</div>
				<div className="v">
					{signed(tiles.growth.terminals + tiles.growth.notAttributed)}
				</div>
				<div className="s">
					terminals {signed(tiles.growth.terminals)} · not attributed{" "}
					{signed(tiles.growth.notAttributed)}
				</div>
			</div>
			<div className="idb-stat">
				<div className="k">findings</div>
				<div className="v">
					{findingsAvailable || findingsKnown ? findingsTotal : "—"}
				</div>
				<div className="s">
					{parts.length > 0 ? (
						[
							...parts.flatMap((p, i) => (i > 0 ? [" · ", p] : [p])),
							findingsAvailable ? null : " · last known",
						]
					) : findingsAvailable ? (
						<span className="ok">none · leak checks passing</span>
					) : findingsKnown ? (
						"none open · last known"
					) : (
						<span className="warn">unavailable</span>
					)}
				</div>
			</div>
		</div>
	);
}

function peakOf(run: InsightsMemoryRun | null, points: InsightsMemoryPoint[]) {
	return Math.max(
		run?.peakTotal ?? 0,
		...points.map((p) => p.totalMax ?? p.total),
	);
}

function Chart({ data }: { data: MemoryViewData }): React.ReactElement {
	return (
		<MemoryRunChart
			points={data.points}
			typical={data.typical}
			findings={data.findings}
			baselineBytes={data.baselineBytes}
			range={data.range}
			onRange={data.setRange}
			runs={data.runs}
			runId={data.runId}
			onRun={data.setRunId}
		/>
	);
}

export function MemoryView({
	processLabels,
	workspaces,
}: {
	processLabels: Record<string, string>;
	workspaces: WorkspaceIndex;
}): React.ReactElement {
	const data = useMemoryViewData();
	const { status, points, findings, captureOn } = data;
	const onAck = (findingId: string) => {
		void data.ack(findingId);
	};
	const findingsList = (
		<MemoryFindings
			findings={findings}
			available={data.findingsAvailable}
			captureOn={captureOn}
			onAck={onAck}
		/>
	);

	let content: React.ReactNode;
	if (status === "loading") {
		content = <div className="idb-loading-line">querying local store…</div>;
	} else if (status === "error") {
		content = (
			<div className="idb-state idb-state--error">
				<span className="glyph">!</span>
				<div className="h">insights store unavailable</div>
				<p className="p">memory data can&apos;t be read right now</p>
			</div>
		);
	} else if (status === "off") {
		content = (
			<>
				<div className="idb-state idb-state--off">
					<span className="glyph">○</span>
					<div className="h">memory capture is off</div>
					<p className="p">
						memory sampling is part of insights capture · turn insights on in
						settings to record app memory over time
					</p>
				</div>
				<div className="mem-body">{findingsList}</div>
			</>
		);
	} else if (status === "empty" && data.runs.length === 0) {
		content = (
			<div className="idb-state idb-state--empty">
				<span className="glyph">◌</span>
				<div className="h">no memory samples yet</div>
				<p className="p">
					sampling starts when the app launches with insights enabled · the
					first samples appear within a minute
				</p>
			</div>
		);
	} else if (status === "empty") {
		// Earlier runs are stored: keep the run picker reachable; the chart
		// carries the `no memory samples yet` copy for the selected run.
		content = (
			<div className="mem-body">
				<div className="mem-grid">
					<Chart data={data} />
					{findingsList}
				</div>
			</div>
		);
	} else {
		const run = data.runs.find((r) => r.appRunId === data.runId) ?? null;
		const last = points[points.length - 1];
		const label = last ? pointQuality(last) : "measured";
		const table = buildTerminalTable(
			data.terminals,
			processLabels,
			workspaces,
			last?.notAttributed ?? 0,
		);
		const tiles = buildMemoryTiles(
			points,
			findings,
			data.typical,
			table.filter((row) => row.held).length,
			run?.awakeMs ?? 0,
			data.runGrowth,
		);
		content = (
			<>
				<Tiles
					tiles={tiles}
					peakBytes={peakOf(run, points)}
					stale={last?.rendererStale === true}
					label={label}
					findingsAvailable={data.findingsAvailable}
					typicalAvailable={data.typicalAvailable}
					findingsKnown={findings.length > 0}
				/>
				<div className="mem-body">
					<div className="mem-grid">
						<Chart data={data} />
						{findingsList}
					</div>
					<MemoryProcesses points={points} />
					<MemoryTerminalTable
						rows={table}
						hasSamples={points.length > 0}
						totalLabel={label}
					/>
				</div>
			</>
		);
	}

	return (
		<div className={`mem-view state-${status}`} data-testid="memory-view">
			{content}
		</div>
	);
}
