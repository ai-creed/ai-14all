import { useEffect, useRef, useState, type Ref } from "react";

import { Icon } from "@/components/ui/icon";
import { CODEX_SAME_WINDOW_TOLERANCE_MS } from "../../../../shared/models/usage.js";
import { badgeAnnouncement, badgeCopy } from "../logic/codex-alert-format";
import type { CodexBadge, CodexWindow } from "../logic/codex-limit-alerts";

interface CodexLimitBadgesProps {
	badges: CodexBadge[];
	nowMs: number;
	onAcknowledge(window: CodexWindow): void;
	onDismiss(window: CodexWindow): void;
	onOpenDetails(): void;
	rootRef?: Ref<HTMLSpanElement>;
}

const MODIFIER: Record<CodexBadge["kind"], string> = {
	warning: "usage-alert--warning",
	limit: "usage-alert--danger",
	reset: "usage-alert--success",
};

const deadline = (b: CodexBadge) =>
	b.kind === "reset" ? b.resetAtMs : b.resetsAtMs;

// Same window and kind as before, allowing for Codex's reset-time jitter.
function sameEvent(prev: CodexBadge | undefined, b: CodexBadge): boolean {
	return (
		prev?.kind === b.kind &&
		Math.abs(deadline(prev) - deadline(b)) <= CODEX_SAME_WINDOW_TOLERANCE_MS
	);
}

interface StatusMessage {
	text: string;
	// Bumped per fresh event so a repeated wording still replaces the node.
	seq: number;
}

// Announces only badges that just appeared (including a same-kind crossing in
// a later window), so acknowledging, dismissing or the reset age ticking over
// is not read out again.
function useStatusMessage(badges: CodexBadge[]): StatusMessage {
	const seen = useRef(new Map<CodexWindow, CodexBadge>());
	const [message, setMessage] = useState<StatusMessage>({ text: "", seq: 0 });
	useEffect(() => {
		const fresh = badges.filter(
			(b) => !sameEvent(seen.current.get(b.window), b),
		);
		seen.current = new Map(badges.map((b) => [b.window, b]));
		if (badges.length === 0) setMessage((m) => ({ ...m, text: "" }));
		else if (fresh.length > 0)
			setMessage((m) => ({
				text: fresh.map(badgeAnnouncement).join(". "),
				seq: m.seq + 1,
			}));
	}, [badges]);
	return message;
}

export function CodexLimitBadges({
	badges,
	nowMs,
	onAcknowledge,
	onDismiss,
	onOpenDetails,
	rootRef,
}: CodexLimitBadgesProps) {
	const message = useStatusMessage(badges);
	// The status region stays mounted at a fixed position: a live region that
	// is inserted together with its text is often not announced.
	return (
		<>
			{badges.length > 0 && (
				<span
					ref={rootRef}
					className="usage-alerts"
					role="group"
					aria-label="Codex limit alerts"
				>
					{badges.map((badge) => {
						const copy = badgeCopy(badge, nowMs);
						const act = () =>
							badge.kind === "limit"
								? onAcknowledge(badge.window)
								: onDismiss(badge.window);
						const acked = badge.kind === "limit" && badge.acknowledged;
						return (
							<span
								key={badge.window}
								className={`usage-alert ${MODIFIER[badge.kind]}${acked ? " usage-alert--acked" : ""}`}
								data-window={badge.window}
							>
								<button
									type="button"
									className="usage-alert__body"
									aria-label={`${copy.label}, ${copy.meta}. Open usage details and ${copy.actionTitle.toLowerCase()}`}
									title={`${copy.label} · ${copy.meta}`}
									onClick={() => {
										onOpenDetails();
										act();
									}}
								>
									<Icon name={badge.kind === "reset" ? "restart" : "alert"} />
									<span className="usage-alert__label">{copy.label}</span>
									<span className="usage-alert__meta">{copy.meta}</span>
								</button>
								<button
									type="button"
									className="usage-alert__action"
									aria-label={copy.actionName}
									title={copy.actionTitle}
									onClick={act}
								>
									<Icon
										name={badge.kind === "limit" ? "md-check" : "md-close"}
									/>
								</button>
							</span>
						);
					})}
				</span>
			)}
			<span role="status" className="sr-only">
				{message.text && <span key={message.seq}>{message.text}</span>}
			</span>
		</>
	);
}
