// Terminals table (spec §9 item 5, prototype `.mem-tt`): one row per
// terminal seen in the range (released ones as history), then the
// `not attributed` and `all terminals` rows that `buildTerminalTable`
// appends. Rows render with `display: contents` wrappers so every cell stays
// a direct grid item of `.mem-tt-grid`.
import type React from "react";
import {
	formatBytes,
	type TerminalTableRow,
} from "../logic/memory-view-model.js";

const MB = 1024 * 1024;
/** Δ this run above this reads as growth (prototype: `> 5` MB → `.up`). */
const DELTA_UP_BYTES = 5 * MB;
const SWATCH_KINDS = new Set(["claude", "codex"]);

function mb1(bytes: number): string {
	return (bytes / MB).toFixed(1) + " MB";
}

function StateCell({
	state,
}: {
	state: TerminalTableRow["state"];
}): React.ReactElement {
	if (state === "orphan")
		return <span className="tt-state orphan">! orphan</span>;
	if (state === null) return <span className="tt-state" />;
	return <span className={`tt-state ${state}`}>● {state}</span>;
}

/** "+2.0" / "−1.5" / "±0" (MB) */
function signedDelta(bytes: number): string {
	const mb = (Math.abs(bytes) / MB).toFixed(1);
	if (mb === "0.0") return "±0";
	return (bytes < 0 ? "−" : "+") + mb;
}

/**
 * A held side shows its estimate; a side released this run shows `released`,
 * its last estimate kept in the tooltip as history (not in the row total).
 */
function SideCell({
	held,
	released,
	absent,
}: {
	held: number | null;
	released: number | null;
	/** Copy when the side was never seen. */
	absent: string;
}): React.ReactElement {
	if (held !== null) return <div className="cell r">{mb1(held)}</div>;
	if (released !== null) {
		return (
			<div
				className="cell r"
				title={`released · last est. ${mb1(released)}`}
				aria-label={`released, last estimate ${mb1(released)}`}
			>
				released
			</div>
		);
	}
	return <div className="cell r">{absent}</div>;
}

function TerminalRow({ row }: { row: TerminalTableRow }): React.ReactElement {
	const swatch = SWATCH_KINDS.has(row.kind) ? row.kind : "shell";
	const width = (row.share ?? 0) * 100;
	return (
		<div className="row-term" style={{ display: "contents" }}>
			<div className="cell tt-name">
				<span className={`tt-sw tt-sw--${swatch}`} />
				{row.label} <span className="ws">· {row.workspace}</span>
			</div>
			<div className="cell">
				<StateCell state={row.state} />
			</div>
			<div className="cell r">
				{row.held ? row.rows.toLocaleString("en-US") : "—"}
			</div>
			<SideCell
				held={row.rendererEst}
				released={row.releasedEst.renderer}
				absent="—"
			/>
			{/* A renderer xterm without a main-process copy: the copy was released. */}
			<SideCell
				held={row.mainEst}
				released={row.releasedEst.main}
				absent={
					row.rendererEst === null && row.releasedEst.renderer === null
						? "—"
						: "released"
				}
			/>
			<div className="cell r">{row.held ? mb1(row.total) : "—"}</div>
			<div className="cell">
				<div className="tt-bar">
					<div className="p" style={{ width: `${width}%` }} />
				</div>
			</div>
			<div
				className={`cell r tt-delta${(row.deltaRun ?? 0) > DELTA_UP_BYTES ? " up" : ""}`}
			>
				{row.deltaRun === null ? "—" : signedDelta(row.deltaRun)}
			</div>
		</div>
	);
}

export function MemoryTerminalTable({
	rows,
	hasSamples,
	totalLabel,
}: {
	/** `buildTerminalTable` output: terminals, then not attributed, then all terminals. */
	rows: TerminalTableRow[];
	hasSamples: boolean;
	/** Label of the measured process total the not attributed row derives from. */
	totalLabel: "measured" | "approximate";
}): React.ReactElement {
	const terminals = rows
		.filter((r) => r.key !== "not-attributed" && r.key !== "all-terminals")
		.sort((a, b) => b.total - a.total);
	const other = rows.find((r) => r.key === "not-attributed");
	const all = rows.find((r) => r.key === "all-terminals");

	return (
		<div className="mem-tt" data-zone="memory-terminals">
			<div className="idb-cell-h">
				<span className="k">terminals · what ai-14all holds per session</span>
				<span className="idb-legend">sorted by total · est.</span>
			</div>
			{!hasSamples ? (
				<div className="mem-none">no memory samples yet</div>
			) : (
				<>
					<div className="mem-tt-grid">
						<div className="hd">session · terminal</div>
						<div className="hd">state</div>
						<div className="hd r">rows</div>
						<div className="hd r">renderer</div>
						<div className="hd r">main copy</div>
						<div className="hd r">total</div>
						<div className="hd">share of terminals</div>
						<div className="hd r">Δ run</div>
						{terminals.map((row) => (
							<TerminalRow key={row.key} row={row} />
						))}
						{other && (
							<div className="row-other" style={{ display: "contents" }}>
								<div className="cell">{other.label}</div>
								<div className="cell">{totalLabel} − est.</div>
								<div className="cell r">—</div>
								<div className="cell r">—</div>
								<div className="cell r">—</div>
								<div className="cell r">{formatBytes(other.total)}</div>
								<div className="cell" />
								<div className="cell r" />
							</div>
						)}
						{all && (
							<div className="row-total" style={{ display: "contents" }}>
								<div className="cell">{all.label}</div>
								<div className="cell" />
								<div className="cell r">{all.rows.toLocaleString("en-US")}</div>
								<div className="cell r">{mb1(all.rendererEst ?? 0)}</div>
								<div className="cell r">{mb1(all.mainEst ?? 0)}</div>
								<div className="cell r">{mb1(all.total)}</div>
								<div className="cell" />
								<div className="cell r" />
							</div>
						)}
					</div>
					<div className="mem-tt-note">
						<b>est.</b> = rows held × cols × 12 B in the renderer and in the
						main-process copy · estimates cover terminal cell storage; drawing
						layer and DOM excluded. <b>not attributed</b> = measured process
						total − all terminal estimates — Electron/Chromium baseline, app UI,
						caches; steady growth here is what the leak checks watch. CLI
						processes running inside terminals (claude, codex, node) are
						separate processes and are not counted.
					</div>
				</>
			)}
		</div>
	);
}
