import type { Ref } from "react";

import { Icon } from "@/components/ui/icon";
import { badgeCopy } from "../logic/codex-alert-format";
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

export function CodexLimitBadges({
	badges,
	nowMs,
	onAcknowledge,
	onDismiss,
	onOpenDetails,
	rootRef,
}: CodexLimitBadgesProps) {
	if (badges.length === 0) return null;
	return (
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
							<Icon name={badge.kind === "limit" ? "md-check" : "md-close"} />
						</button>
					</span>
				);
			})}
		</span>
	);
}
