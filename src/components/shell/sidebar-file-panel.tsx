import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { DocumentContent } from "@/components/workspace/doc-view";
import { useUiStore, useVaultStore } from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { paperDirFromPath } from "@/lib/paper/detect";
import { revokePdfViewerSource } from "@/lib/paper/media";
import { notesPathForPaper } from "@/lib/paper/paths";
import { removeTabAnnotations } from "@/lib/pdf/annotations-store";
import { usePdfTranslationPaneOpen } from "@/lib/pdf/document-surface";
import type { SidebarPanelParams } from "@/lib/shell/sidebar-tabs";
import { joinVaultPath } from "@/lib/vault/path";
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
import { revokeTabMediaSources } from "@/lib/workspace/tabs/resources";
import { imageMimeFromPath } from "@/lib/workspace/viewer";
import {
	sidebarFilePdf,
	sidebarPreviewPdf,
	sidebarTextActions,
	useSidebarEditor,
} from "./sidebar-file-view";

const pendingPdfReads = new Map<string, Promise<SidebarFileData>>();

function readPanelFile(vault: string, target: SidebarFileTarget) {
	if (target.kind !== "pdf") return readSidebarFile(vault, target);
	const path = joinVaultPath(vault, target.vaultRelPath);
	const pending = pendingPdfReads.get(path);
	if (pending) return pending;
	const read = readSidebarFile(vault, target).finally(() => {
		pendingPdfReads.delete(path);
	});
	pendingPdfReads.set(path, read);
	return read;
}

export function SidebarFilePanel({
	api,
	params,
}: IDockviewPanelProps<SidebarPanelParams>) {
	const { t } = useTranslation("app");
	const target = params.target as SidebarFileTarget;
	const vault = useVaultStore((store) => store.vaultPath) ?? "";
	const paperFolders = useVaultStore((store) => store.paperFolders);
	const railOpen = useUiStore(
		(store) => store.rightSidebarOpen || store.rightRailSlidingOut,
	);
	const [visible, setVisible] = useState(api.isVisible);
	const [htmlGrant, setHtmlGrant] = useState(params.file?.htmlGrant);
	const [loadError, setLoadError] = useState<string>();
	const tab = useStore(sidebarDocuments, (store) =>
		store.tabs.find((tab) => tab.id === api.id),
	);
	const editor = useSidebarEditor(vault);
	const path = joinVaultPath(vault, target.vaultRelPath);
	const paper =
		target.kind === "pdf"
			? sidebarPaperForPdf(path, paperFolders)
			: paperDirFromPath(path, paperFolders);
	const paperNotes = paper ? notesPathForPaper(paper) : null;
	const notesPath =
		target.kind === "notes" && path !== paperNotes ? null : paperNotes;
	const pane = target.pane;
	const mode = pane ?? (target.kind === "notes" ? "markdown" : target.kind);
	const comparisonOpen = usePdfTranslationPaneOpen(api.id, paper);

	useEffect(() => {
		const listener = api.onDidVisibilityChange(({ isVisible }) =>
			setVisible(isVisible),
		);
		return () => listener.dispose();
	}, [api]);
	useEffect(() => {
		setSidebarDocuments((tabs) => [
			...tabs,
			{ ...createPlaceholderTab(path, mode, api.id), pane },
		]);
		return () => {
			removeTabAnnotations([api.id]);
			revokeTabMediaSources(
				getSidebarDocuments().find((tab) => tab.id === api.id) ?? null,
			);
			setSidebarDocuments((tabs) => tabs.filter((tab) => tab.id !== api.id));
		};
	}, [api.id, mode, pane, path]);
	useEffect(() => {
		patchSidebarDocument(api.id, { notesPath });
	}, [api.id, notesPath]);
	useEffect(() => {
		if ((!railOpen || (!visible && !comparisonOpen)) && !params.file) return;
		if (tab?.loaded || loadError) return;
		let cancelled = false;
		const apply = (data: SidebarFileData) => {
			if (cancelled) return;
			const nextImageUrl = data.imageBytes
				? URL.createObjectURL(
						new Blob([data.imageBytes], { type: imageMimeFromPath(path) }),
					)
				: null;
			const previousImageUrl = getSidebarDocuments().find(
				(candidate) => candidate.id === api.id,
			)?.imageUrl;
			if (previousImageUrl && previousImageUrl !== nextImageUrl)
				revokePdfViewerSource(previousImageUrl);
			setHtmlGrant(data.htmlGrant);
			patchSidebarDocument(api.id, {
				pdfBytes: data.pdfBytes ?? null,
				imageUrl: nextImageUrl,
				markdownSeed: data.markdown ?? "",
				notesSeed: data.markdown ?? "",
				textSeed: data.text ?? "",
				loaded: true,
			});
		};
		const sourceBytes = pane
			? getSidebarDocuments().find((tab) => tab.id === target.sourceViewId)
					?.pdfBytes
			: null;
		if (params.file) apply(params.file);
		else if (sourceBytes) apply({ pdfBytes: sourceBytes });
		else
			void readPanelFile(vault, target).then(apply, (error: unknown) => {
				if (!cancelled) setLoadError(errorText(error));
			});
		return () => {
			cancelled = true;
		};
	}, [
		api.id,
		comparisonOpen,
		path,
		pane,
		params.file,
		target,
		vault,
		visible,
		railOpen,
		tab?.loaded,
		loadError,
	]);

	if (loadError)
		return (
			<div className="flex h-full flex-col items-start gap-2 overflow-auto p-4 text-sm">
				<p role="status">{loadError}</p>
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						setLoadError(undefined);
					}}
				>
					{t("sidebarTabs.retry")}
				</Button>
			</div>
		);
	if (!tab) return null;
	return (
		<div
			data-sidebar-view={api.id}
			className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
		>
			<DocumentContent
				tab={tab}
				active={visible && railOpen}
				keepMounted
				vaultPath={vault}
				editor={editor}
				pdf={
					target.kind === "pdf" && !paper ? sidebarPreviewPdf : sidebarFilePdf
				}
				text={sidebarTextActions}
				localHtmlGrant={htmlGrant}
			/>
		</div>
	);
}
