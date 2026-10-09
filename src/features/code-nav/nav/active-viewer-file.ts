// The worktree-relative file shown in the main viewer (InlineEditor or
// DiffViewer). The viewer's Monaco model is `inmemory://`, so providers cannot
// recover the caller file from the model URI; the viewer publishes it here.
let current: string | null = null;

export function setActiveViewerFile(relFile: string | null): void {
	current = relFile;
}

export function getActiveViewerFile(): string | null {
	return current;
}
