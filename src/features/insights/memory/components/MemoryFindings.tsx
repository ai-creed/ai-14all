// Findings list (spec §9 item 3, prototype `#finds`): severity glyph, word
// and color, a per-rule title and description, time, the log ref an agent
// greps `memory-warnings.jsonl` for, `copy log ref`, and `acknowledge`
// (disabled while capture is off, spec §11a.3).
import { useEffect, useState } from "react";
import type React from "react";
import type { InsightsMemoryFinding } from "../../../../../shared/contracts/commands.js";
import { formatBytes } from "../logic/memory-view-model.js";

const MB = 1024 * 1024;
const COPIED_RESET_MS = 2_000;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const SEVERITY_GLYPH: Record<InsightsMemoryFinding["severity"], string> = {
	critical: "!",
	warning: "▲",
	notice: "◆",
};

/** "tue 22:19" */
function formatTime(ms: number): string {
	const d = new Date(ms);
	return `${DAYS[d.getDay()]} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function num(evidence: Record<string, unknown>, key: string): number | null {
	const v = evidence[key];
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function count(evidence: Record<string, unknown>, key: string): number {
	const v = evidence[key];
	return Array.isArray(v) ? v.length : 0;
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function trendDetail(evidence: Record<string, unknown>): string {
	const slope = num(evidence, "slopeMBPerH");
	const r2 = num(evidence, "r2");
	const windowH = num(evidence, "windowH");
	const parts = [
		slope !== null ? `+${slope.toFixed(1)} MB/h after GC` : "rising after GC",
		windowH !== null ? `over ${windowH} awake h` : null,
	].filter(Boolean);
	return parts.join(" ") + (r2 !== null ? ` (fit r² ${r2.toFixed(2)}).` : ".");
}

function describeFinding(f: InsightsMemoryFinding): {
	title: string;
	detail: string;
} {
	const e = f.evidence;
	const where = f.process ?? "app";
	switch (f.rule) {
		case "orphan-terminal":
			return {
				title: "terminal held after its session was removed",
				detail: `the ${where} process still holds terminal ${f.subject ?? "—"} although its session is gone.`,
			};
		case "count-mismatch":
			return {
				title: "terminal count does not match open sessions",
				detail: `the ${where} process holds ${plural(count(e, "extra"), "unexpected terminal")} and misses ${plural(count(e, "missing"), "expected terminal")} for 10 min or more.`,
			};
		case "heap-trend": {
			const termMB = num(e, "terminalEstGrowthMB");
			return {
				title: `${where} JS heap rising steadily`,
				detail:
					trendDetail(e) +
					(termMB !== null
						? ` Terminal estimates grew ${termMB.toFixed(1)} MB over the same window, so the growth is outside the terminals.`
						: ""),
			};
		}
		case "unattributed-growth":
			return {
				title: "memory outside terminals growing steadily",
				detail: `not attributed memory ${trendDetail(e)}`,
			};
		case "above-typical": {
			const total = num(e, "ruleTotal");
			const p25 = num(e, "p25");
			const p75 = num(e, "p75");
			const runs = num(e, "runs");
			return {
				title: "app memory above your usual range",
				detail:
					total !== null && p25 !== null && p75 !== null
						? `${formatBytes(total)} vs ${formatBytes(p25)}–${formatBytes(p75)} typical at the same uptime (p25–p75${runs !== null ? `, last ${runs} runs` : ""}).`
						: "above the p75 of your recent runs at the same uptime.",
			};
		}
		case "absolute-ceiling": {
			const total = num(e, "ruleTotal");
			const ceiling = num(e, "ceilingBytes") ?? 3 * 1024 * MB;
			return {
				title: `app memory above ${formatBytes(ceiling)}`,
				detail: `${total !== null ? formatBytes(total) : "app total"} for 5 min or more.`,
			};
		}
	}
}

function FindingRow({
	finding,
	captureOn,
	onAck,
}: {
	finding: InsightsMemoryFinding;
	captureOn: boolean;
	onAck: (findingId: string) => void;
}): React.ReactElement {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return undefined;
		const id = setTimeout(() => setCopied(false), COPIED_RESET_MS);
		return () => clearTimeout(id);
	}, [copied]);
	const { title, detail } = describeFinding(finding);
	const acked = finding.acknowledgedAt !== null;
	const copy = () => {
		void navigator.clipboard
			?.writeText(finding.findingId)
			.then(() => setCopied(true))
			.catch(() => undefined);
	};
	return (
		<div className={`mem-find is-${finding.severity}`}>
			<span className="g" aria-hidden="true">
				{SEVERITY_GLYPH[finding.severity]}
			</span>
			<div>
				<div>
					<span className="t">{title}</span>
					<span className="sev">{finding.severity}</span>
				</div>
				<div className="d">{detail}</div>
				<div className="ref">
					{formatTime(finding.firstSeen)} · {finding.state} ·{" "}
					<code>{finding.findingId}</code>
					<button type="button" className="idb-act" onClick={copy}>
						{copied ? "copied" : "copy log ref"}
					</button>
					<button
						type="button"
						className="idb-act"
						disabled={!captureOn || acked}
						title={
							captureOn
								? undefined
								: "memory capture is off — turn it on to acknowledge"
						}
						onClick={() => onAck(finding.findingId)}
					>
						{acked ? "acknowledged" : "acknowledge"}
					</button>
				</div>
			</div>
		</div>
	);
}

export function MemoryFindings({
	findings,
	available = true,
	captureOn,
	onAck,
}: {
	findings: InsightsMemoryFinding[];
	/** False when the findings read failed; `findings` is then the last known list. */
	available?: boolean;
	captureOn: boolean;
	onAck: (findingId: string) => void;
}): React.ReactElement {
	const open = findings.filter((f) => f.state === "open").length;
	const legend = !available
		? findings.length > 0
			? "unavailable · last known"
			: "unavailable"
		: open > 0
			? `${open} open`
			: "";
	return (
		<div className="idb-cell" data-zone="memory-findings">
			<div className="idb-cell-h">
				<span className="k">findings · this run</span>
				<span className="idb-legend">{legend}</span>
			</div>
			<div className="mem-finds">
				{findings.length > 0 ? (
					findings.map((f) => (
						<FindingRow
							key={f.findingId}
							finding={f}
							captureOn={captureOn}
							onAck={onAck}
						/>
					))
				) : available ? (
					<div className="mem-none">
						<span className="ok">●</span> no findings this run · heap trend,
						orphan and count checks passing
					</div>
				) : (
					<div className="mem-none">
						! findings unavailable · this run&apos;s findings can&apos;t be read
						right now
					</div>
				)}
			</div>
		</div>
	);
}
