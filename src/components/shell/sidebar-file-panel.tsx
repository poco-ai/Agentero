import type { IDockviewPanelProps } from "dockview-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { DocumentContent } from "@/components/workspace/doc-view";
import { useUiStore, useVaultStore } from "@/hooks/use-app-stores";
import { usePdfTranslationPaneOpen } from "@/hooks/use-pdf-document-surface";
import { errorText } from "@/lib/core/error";
import {
	leaseBlobViewerSource,
	revokePdfViewerSource,
} from "@/lib/paper/media";
import { notesPathForPaper } from "@/lib/paper/paths";
import { removeTabAnnotations } from "@/lib/pdf/annotations-store";
import { paperDirFromPath } from "@/lib/vault/paper-folders";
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
import type { SidebarPanelParams } from "@/lib/workspace/sidebar-tabs";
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
	if (target.kind !== "pdf")
		// A notes tab may show the paper's canonical note before it exists on
		// disk; the editor seeds it on the first save.
		return readSidebarFile(vault, target, { allowMissingNotes: true });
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
	const path = joinVaultPath(vault, target.vaultRelPath);
	const [visible, setVisible] = useState(api.isVisible);
	const [html, setHtml] = useState(() => ({
		path,
		grant: params.file?.htmlGrant,
	}));
	const [failedLoad, setFailedLoad] = useState<{
		path: string;
		message: string;
	}>();
	const loadError = failedLoad?.path === path ? failedLoad.message : undefined;
	const tab = useStore(sidebarDocuments, (store) =>
		store.tabs.find((tab) => tab.id === api.id),
	);
	const editor = useSidebarEditor(vault);
	const paper =
		target.kind === "pdf"
			? sidebarPaperForPdf(path, paperFolders)
			: paperDirFromPath(path, paperFolders);
	const notesPath =
		target.kind === "notes"
			? (params.paperNotes ?? null)
			: paper
				? notesPathForPaper(paper)
				: null;
	const pane = target.pane;
	const mode = pane ?? (target.kind === "notes" ? "markdown" : target.kind);
	const comparisonOpen = usePdfTranslationPaneOpen(api.id, paper);
	// Dockview moves the live document record in place. Register it for the
	// panel's lifetime so path changes don't discard seeds or editor state.
	const [initialDocument] = useState(() => ({
		...createPlaceholderTab(path, mode, api.id),
		pane,
		title: api.title ?? "",
		notesPath,
	}));

	useEffect(() => {
		const listener = api.onDidVisibilityChange(({ isVisible }) =>
			setVisible(isVisible),
		);
		return () => listener.dispose();
	}, [api]);
	useEffect(() => {
		setSidebarDocuments((tabs) => [...tabs, initialDocument]);
		return () => {
			removeTabAnnotations([api.id]);
			revokeTabMediaSources(
				getSidebarDocuments().find((tab) => tab.id === api.id) ?? null,
			);
			setSidebarDocuments((tabs) => tabs.filter((tab) => tab.id !== api.id));
		};
	}, [api.id, initialDocument]);
	useEffect(() => {
		patchSidebarDocument(api.id, { notesPath });
	}, [api.id, notesPath]);
	useEffect(() => {
		if ((!railOpen || (!visible && !comparisonOpen)) && !params.file) return;
		if (tab?.path !== path || tab.loaded || loadError) return;
		let cancelled = false;
		const apply = (data: SidebarFileData) => {
			const current = getSidebarDocuments().find((tab) => tab.id === api.id);
			if (cancelled || !current || current.path !== path) return;
			const nextImageUrl = data.imageBytes
				? leaseBlobViewerSource(
						new Blob([data.imageBytes], {
							type: imageMimeFromPath(path),
						}),
					)
				: null;
			const previousImageUrl = current.imageUrl;
			if (previousImageUrl && previousImageUrl !== nextImageUrl)
				revokePdfViewerSource(previousImageUrl);
			setHtml({ path, grant: data.htmlGrant });
			patchSidebarDocument(api.id, {
				pdfBytes: data.pdfBytes ?? null,
				imageUrl: nextImageUrl,
				markdownSeed: data.markdown ?? "",
				notesSeed: data.markdown ?? "",
				textSeed: data.text ?? "",
				loaded: true,
				// A rail notes tab swaps documents in place (same panel id), so the
				// fresh seed must arrive with a reload signal or the editor keeps
				// the previous note.
				...(!current.loaded
					? {
							notesKey: current.notesKey + 1,
							seedKey: current.seedKey + 1,
						}
					: {}),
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
				if (!cancelled) setFailedLoad({ path, message: errorText(error) });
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
		tab?.path,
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
						setFailedLoad(undefined);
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
				localHtmlGrant={html.path === tab.path ? html.grant : undefined}
			/>
		</div>
	);
}
