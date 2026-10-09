/**
 * Worktree-relative path of the file a Monaco model shows, for ranking
 * definitions by import graph and for "which declaration is under the cursor".
 * Provisioned preview models are `file://` URIs under the worktree root; the
 * main viewer's model is `inmemory://`, so it falls back to the file the viewer
 * published. Returns undefined when neither applies (ranking stays neutral).
 */
export function callerFileFor(
	modelUri: string,
	worktreeRoot: string | null,
	activeViewerFile: string | null,
): string | undefined {
	if (modelUri.startsWith("file://") && worktreeRoot) {
		const root = worktreeRoot.endsWith("/") ? worktreeRoot : `${worktreeRoot}/`;
		const path = decodeURIComponent(new URL(modelUri).pathname);
		if (path.startsWith(root)) return path.slice(root.length);
	}
	return activeViewerFile ?? undefined;
}
