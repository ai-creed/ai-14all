import * as monaco from "monaco-editor";
import { codeNavClient } from "../ipc/client.js";
import { getActiveWorktreeRef } from "../nav/active-worktree-ref.js";
import { getModelProvisioner } from "../nav/router-singleton.js";
import { buildDefinitionLocations } from "./build-definition-locations.js";
import { buildReferenceLocations } from "./build-reference-locations.js";
import type { ProvisionRef } from "./model-provisioner.js";
import { receiverHint } from "./receiver-hint.js";

/**
 * Worktree-relative path for a provisioned file:// preview model. The viewer's
 * own model is `inmemory://` (no caller file), so ranking stays neutral there.
 */
function relativeFromUri(uri: string): string | undefined {
	if (!uri.startsWith("file://")) return undefined;
	const ref = getActiveWorktreeRef();
	if (!ref?.worktreeRoot) return undefined;
	const root = ref.worktreeRoot.endsWith("/")
		? ref.worktreeRoot
		: `${ref.worktreeRoot}/`;
	const path = decodeURIComponent(new URL(uri).pathname);
	return path.startsWith(root) ? path.slice(root.length) : undefined;
}

function toRange(r: {
	startLine: number;
	startCol: number;
	endLine: number;
	endCol: number;
}): monaco.Range {
	return new monaco.Range(r.startLine, r.startCol, r.endLine, r.endCol);
}

/**
 * Find References: resolve the word to its top-ranked definition (same ranking
 * as Go to Definition, so it works from a call site as well as from the
 * declaration), then list that function's call sites. Locations are file://
 * models provisioned exactly like definitions, so Monaco's peek can render
 * previews. IPC errors are swallowed (quiet on un-indexed worktrees).
 */
export const referenceProvider: monaco.languages.ReferenceProvider = {
	async provideReferences(model, position, context) {
		const word = model.getWordAtPosition(position);
		if (!word) return [];
		const ref = getActiveWorktreeRef();
		const provisioner = getModelProvisioner();
		if (!ref || !provisioner) return [];
		const callerFile = relativeFromUri(model.uri.toString());
		const hint = receiverHint(
			model.getLineContent(position.lineNumber),
			word.startColumn,
		);
		let defs: Awaited<ReturnType<typeof codeNavClient.findDefinitions>>;
		try {
			defs = await codeNavClient.findDefinitions(
				{ workspaceId: ref.workspaceId, worktreeId: ref.worktreeId },
				{ name: word.word, callerFile, ...hint },
			);
		} catch {
			return [];
		}
		const target = defs[0];
		if (!target) return [];
		let rows: Awaited<ReturnType<typeof codeNavClient.findReferences>>;
		try {
			rows = await codeNavClient.findReferences(
				{ workspaceId: ref.workspaceId, worktreeId: ref.worktreeId },
				{ fnId: target.id },
			);
		} catch {
			return [];
		}
		const provRef: ProvisionRef = {
			workspaceId: ref.workspaceId,
			worktreeId: ref.worktreeId,
			worktreeRoot: ref.worktreeRoot,
		};
		const ensure = (r: ProvisionRef, rel: string) =>
			provisioner.ensureModel(r, rel);
		const out: monaco.languages.Location[] = [];
		if (context.includeDeclaration) {
			for (const d of await buildDefinitionLocations([target], provRef, ensure))
				out.push({
					uri: monaco.Uri.parse(d.uriString),
					range: toRange(d.range),
				});
		}
		for (const l of await buildReferenceLocations(rows, provRef, ensure))
			out.push({ uri: monaco.Uri.parse(l.uriString), range: toRange(l.range) });
		return out;
	},
};
