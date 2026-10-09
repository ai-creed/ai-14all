import { DiffEditor } from "@monaco-editor/react";
import type { editor as MonacoEditor } from "monaco-editor";
import { useEffect, useRef } from "react";
import type { ResolvedTheme } from "../../../lib/use-theme";
import { setActiveViewerFile } from "../../code-nav/nav/active-viewer-file";

const EXTENSION_TO_LANGUAGE: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	js: "javascript",
	jsx: "javascript",
	json: "json",
	css: "css",
	html: "html",
	md: "markdown",
	sh: "shell",
	bash: "shell",
	py: "python",
	rs: "rust",
	go: "go",
	yaml: "yaml",
	yml: "yaml",
	toml: "ini",
	sql: "sql",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
};

type Props = {
	path: string;
	content: string;
	originalContent: string;
	modifiedContent: string;
	resolvedTheme: ResolvedTheme;
	onMount?: (
		filePath: string,
		editor: MonacoEditor.IStandaloneDiffEditor,
	) => void;
};

function languageFromPath(path: string): string | undefined {
	const ext = path.split(".").pop()?.toLowerCase();
	return ext ? EXTENSION_TO_LANGUAGE[ext] : undefined;
}

export function DiffViewer({
	path,
	originalContent,
	modifiedContent,
	resolvedTheme,
	onMount,
}: Props) {
	const editorRef = useRef<MonacoEditor.IStandaloneDiffEditor | null>(null);

	// Publish the viewed file for code-nav (the diff models are inmemory://, so
	// providers cannot recover the caller file from the model URI).
	useEffect(() => {
		setActiveViewerFile(path);
		return () => setActiveViewerFile(null);
	}, [path]);

	useEffect(() => {
		return () => {
			// Null out models before @monaco-editor/react disposes the editor so
			// DiffEditorWidget can reset cleanly — avoids "TextModel disposed before
			// DiffEditorWidget model got reset" invariant error.
			editorRef.current?.setModel(null);
		};
	}, []);

	return (
		<div className="shell-viewer" data-readonly-editor="true">
			<div className="shell-viewer__header">
				<div className="shell-viewer__title">{path}</div>
				<div className="shell-viewer__meta">Diff vs HEAD</div>
			</div>
			<DiffEditor
				height="100%"
				language={languageFromPath(path)}
				theme={resolvedTheme === "light" ? "vs" : "vs-dark"}
				original={originalContent}
				modified={modifiedContent}
				options={{
					readOnly: true,
					fontSize: 12,
					renderSideBySide: true,
					minimap: { enabled: false },
					scrollBeyondLastLine: false,
					glyphMargin: true,
				}}
				onMount={(editor, monacoInstance) => {
					editorRef.current = editor;
					// Jump to the top-ranked definition on cmd+click instead of the
					// multi-result peek (⌥F12 still peeks). Applies to the editable
					// (modified) side where navigation happens.
					editor.getModifiedEditor?.()?.updateOptions?.({
						gotoLocation: {
							multipleDefinitions: "goto",
							multipleDeclarations: "goto",
							multipleTypeDefinitions: "goto",
							multipleImplementations: "goto",
						},
					});
					// E2E hook: expose the modified-side editor so Playwright can
					// drive the same openLink action a cmd+click on a rendered
					// cortex:// link would. Harmless in prod.
					if (typeof window !== "undefined") {
						(
							window as unknown as {
								__codeNavTestDiffModifiedEditor?: ReturnType<
									typeof editor.getModifiedEditor
								>;
							}
						).__codeNavTestDiffModifiedEditor = editor.getModifiedEditor();
					}
					// Register code-nav providers + cortex:// link opener on the
					// EXACT monaco instance this diff editor uses, so document-link
					// clicks route through IOpenerService where our link opener
					// lives. Lazy-imported to keep monaco out of jsdom tests.
					void import("../../code-nav/monaco/register")
						.then(({ ensureCortexNavRegistered }) =>
							ensureCortexNavRegistered(monacoInstance),
						)
						.catch(() => {});
					onMount?.(path, editor);
				}}
			/>
		</div>
	);
}
