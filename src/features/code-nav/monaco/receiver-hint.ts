export interface ReceiverHint {
	receiver?: string;
	preferSameFile?: boolean;
}

const SELF_RECEIVERS = new Set(["this", "self", "cls"]);
// `<identifier> .` or `<identifier> ?.` immediately before the word, whitespace allowed.
const RECEIVER_RE = /([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*$/;

/**
 * Derive a ranking hint for Go to Definition from the text left of the word
 * under the cursor. `runner.run` → receiver `runner`; `this.run` →
 * preferSameFile; `super.run` and free calls → no hint. Columns are Monaco's
 * 1-indexed word start.
 */
export function receiverHint(
	lineText: string,
	wordStartColumn: number,
): ReceiverHint {
	const before = lineText.slice(0, Math.max(0, wordStartColumn - 1));
	const receiver = RECEIVER_RE.exec(before)?.[1];
	if (!receiver) return {};
	if (SELF_RECEIVERS.has(receiver)) return { preferSameFile: true };
	if (receiver === "super") return {};
	return { receiver };
}
