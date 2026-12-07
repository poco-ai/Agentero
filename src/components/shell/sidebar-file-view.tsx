import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { DocumentContent } from "@/components/workspace/doc-view";
import { useSettings, useVaultStore } from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { paperDirFromPath } from "@/lib/paper/detect";
import { notesPathForPaper } from "@/lib/paper/paths";
import {
	removeTabAnnotations,
	setTabAsks,
	setTabHighlights,
	setTabVisualTraces,
} from "@/lib/pdf/annotations-store";
import { registerPdfDocumentSurface } from "@/lib/pdf/document-surface";
import { resolveFontFamilyCss } from "@/lib/settings";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import {
	closeSidebarTranslation,
	openSidebarTranslation,
	sidebarPanelTarget,
	sidebarTranslationOpen,
} from "@/lib/shell/sidebar-tabs";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { refreshTree } from "@/lib/vault/store";
import { renameWikiHeadingAction } from "@/lib/wiki/actions";
import { persistFile, persistTextFile } from "@/lib/workspace/persistence";
import {
	getSidebarDocuments,
	patchSidebarDocument,
	setSidebarDocuments,
	sidebarDocuments,
} from "@/lib/workspace/sidebar-documents";
import {
	readSidebarFile,
	type SidebarFileData,
	type SidebarFileTarget,
	sidebarPaperForPdf,
} from "@/lib/workspace/sidebar-files";
import { createPlaceholderTab } from "@/lib/workspace/tabs/model";
import { applyMarkdownConflictChoice } from "@/lib/workspace/tabs/notes-split";
import { revokeTabMediaSources } from "@/lib/workspace/tabs/resources";
import { markdownEditorFor } from "@/lib/workspace/viewer/markdown-editor-registry";
import { registerPdfHandle } from "@/lib/workspace/viewer/pdf-viewer-registry";

export const sidebarFilePdf = {
	onOpenSettings: () => openSettingsWindow("translate"),
	registerHandle: registerPdfHandle,
	onHighlightsChange: setTabHighlights,
	onAsksChange: setTabAsks,
	onVisualTracesChange: setTabVisualTraces,
};

/** Preview pane: no translation comparison UI, same annotations/persistence. */
export const sidebarPreviewPdf = { ...sidebarFilePdf, plainViewer: true };

export const sidebarTextActions = {
	onPersistFile: persistTextFile,
	onManualSave: () => {},
	onTabPatch: patchSidebarDocument,
};

registerPdfDocumentSurface({
	id: "sidebar",
	tabs: getSidebarDocuments,
	subscribe: sidebarDocuments.subscribe,
	translationSourceId: (viewId) => {
		const target = sidebarPanelTarget(viewId);
		return target?.kind === "pdf" && target.pane === "translation"
			? target.sourceViewId
			: null;
	},
	translationPaneOpen: sidebarTranslationOpen,
	openTranslation: (viewId) => {
		const bytes = getSidebarDocuments().find(
			(tab) => tab.id === viewId,
		)?.pdfBytes;
		if (bytes) openSidebarTranslation(viewId, bytes);
	},
	closeTranslation: closeSidebarTranslation,
});

export function useSidebarEditor(vault: string) {
	const { t } = useTranslation("app");
	const fontSize = useSettings((store) => store.editorFontSize);
	const textFontFamily = useSettings((store) => store.textFontFamily);
	const lineHeight = useSettings((store) => store.editorLineHeight);
	const showToolbar = useSettings((store) => store.showEditorToolbar);
	return useMemo(
		() => ({
			fontSize,
			fontFamily: resolveFontFamilyCss(textFontFamily, "text"),
			lineHeight,
			showToolbar,
			notesPlaceholder: t("editor.notesPlaceholder"),
			markdownPlaceholder: t("editor.markdownPlaceholder"),
			onPersistFile: persistFile,
			onResolveMarkdownConflict: (
				viewId: string,
				action: "keep" | "load" | "hold",
				disk: string,
			) => {
				setSidebarDocuments((tabs) =>
					applyMarkdownConflictChoice(tabs, viewId, action, disk),
				);
			},
			onAssetsChanged: () => {
				void refreshTree(vault);
			},
			onTabPatch: patchSidebarDocument,
			onRenameHeading: isRemoteVaultHandle(vault)
				? undefined
				: renameWikiHeadingAction,
		}),
		[fontSize, textFontFamily, lineHeight, showToolbar, t, vault],
	);
}

/**
 * One file rendered in the rail's document surface. The caller owns the id and
 * mounts a fresh preview per file so annotations/media never bleed between
 * files; cleanup drops the store tab and its resources.
 */
export function SidebarFilePreview({
	id,
	target,
	active,
}: {
	id: string;
	target: SidebarFileTarget;
	active: boolean;
}) {
	const { t } = useTranslation("app");
	const vault = useVaultStore((store) => store.vaultPath) ?? "";
	const paperFolders = useVaultStore((store) => store.paperFolders);
	const editor = useSidebarEditor(vault);
	const [htmlGrant, setHtmlGrant] = useState<SidebarFileData["htmlGrant"]>();
	const [loadError, setLoadError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	const tab = useStore(sidebarDocuments, (store) =>
		store.tabs.find((candidate) => candidate.id === id),
	);
	const path = joinVaultPath(vault, target.vaultRelPath);
	const previewMode = target.kind === "notes" ? "markdown" : target.kind;
	const paper =
		target.kind === "pdf"
			? sidebarPaperForPdf(path, paperFolders)
			: paperDirFromPath(path, paperFolders);
	const paperNotes = paper ? notesPathForPaper(paper) : null;
	const notesPath =
		target.kind === "notes" && path !== paperNotes ? null : paperNotes;

	useEffect(() => {
		setSidebarDocuments((tabs) => [
			...tabs,
			createPlaceholderTab(path, previewMode, id),
		]);
		return () => {
			const editorHandle = markdownEditorFor(id);
			if (editorHandle?.hasPendingSource()) void editorHandle.flushSource();
			removeTabAnnotations([id]);
			revokeTabMediaSources(
				getSidebarDocuments().find((candidate) => candidate.id === id) ?? null,
			);
			setSidebarDocuments((tabs) =>
				tabs.filter((candidate) => candidate.id !== id),
			);
		};
	}, [id, path, previewMode]);

	useEffect(() => {
		patchSidebarDocument(id, { notesPath });
	}, [id, notesPath]);

	useEffect(() => {
		let cancelled = false;
		// `attempt` re-runs this read after the user retries a failed load.
		if (attempt > 0) setHtmlGrant(undefined);
		void readSidebarFile(vault, target).then(
			(data) => {
				if (cancelled) return;
				setHtmlGrant(data.htmlGrant);
				patchSidebarDocument(id, {
					pdfBytes: data.pdfBytes ?? null,
					markdownSeed: data.markdown ?? "",
					notesSeed: data.markdown ?? "",
					textSeed: data.text ?? "",
					loaded: true,
				});
			},
			(error: unknown) => {
				if (!cancelled) setLoadError(errorText(error));
			},
		);
		return () => {
			cancelled = true;
		};
	}, [attempt, id, target, vault]);

	if (loadError)
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm">
				<p role="status" className="text-muted-foreground">
					{loadError}
				</p>
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => {
						setLoadError(undefined);
						setAttempt((value) => value + 1);
					}}
				>
					{t("sidebarTabs.retry")}
				</Button>
			</div>
		);
	if (!tab) return null;
	return (
		<div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
			<DocumentContent
				tab={tab}
				active={active}
				keepMounted
				vaultPath={vault}
				editor={editor}
				pdf={sidebarPreviewPdf}
				text={sidebarTextActions}
				localHtmlGrant={htmlGrant}
			/>
		</div>
	);
}
