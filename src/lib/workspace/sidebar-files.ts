import { lstat, stat } from "@tauri-apps/plugin-fs";
import i18n from "@/i18n";
import { commands, type HtmlPreviewGrant } from "@/lib/core/bindings";
import { callApiResult } from "@/lib/core/ipc";
import {
	basenameOf,
	dirnameOf,
	normalizeLocalPath,
	normalizePath,
} from "@/lib/core/path";
import { isPaperDirectory, paperDirFromPath } from "@/lib/paper/detect";
import { canonicalPaperPdfPath, findLocalPdfPath } from "@/lib/paper/media";
import { notesPathForPaper } from "@/lib/paper/paths";
import { isResearchTablePath } from "@/lib/research-table/model";
import { fuzzyScore } from "@/lib/shell/commands/match";
import { readVaultBytes, readVaultFile } from "@/lib/vault/fs";
import { joinVaultPath } from "@/lib/vault/path";
import { isMarkdownPath, isTextOpenable } from "@/lib/vault/path-kinds";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { ensureLocalFsScope } from "@/lib/vault/scope";
import { getVaultPath, vaultStore } from "@/lib/vault/store";
import { isPathMissingError } from "@/lib/vault/tree";
import type { FileNode } from "@/lib/vault/types";
import type { WikiSearchCandidate } from "@/lib/wiki/api";
import { dockHandle } from "@/lib/workspace/dock-registry";
import { resumePaperNote } from "@/lib/workspace/paper-notes";
import { getActiveTab, getTabs } from "@/lib/workspace/store";
import { tabIsPaperNoteDocument } from "@/lib/workspace/tabs/notes-split";
import { isHtmlPath, isImagePath } from "@/lib/workspace/viewer";

export type SidebarFileData = {
	pdfBytes?: ArrayBuffer;
	markdown?: string;
	text?: string;
	imageBytes?: Uint8Array<ArrayBuffer>;
	htmlGrant?: HtmlPreviewGrant;
};

export type SidebarFileTarget = {
	vaultRelPath: string;
} & (
	| { kind: "pdf"; pane: "translation"; sourceViewId: string }
	| {
			kind: "pdf" | "notes" | "html" | "image" | "text" | "research-table";
			pane?: undefined;
	  }
);

/**
 * PDFs a paper's translation step writes beside its source. They are
 * generated artifacts: search and entry pages skip them, while a direct link
 * still opens them as a plain PDF.
 */
const GENERATED_TRANSLATION_PDF =
	/^papers\/.+\/translations\/(?:translated|bilingual)\.pdf$/i;

export function isGeneratedTranslationPdf(vaultRelPath: string): boolean {
	return GENERATED_TRANSLATION_PDF.test(vaultRelPath);
}

export function sidebarVaultRelative(
	vault: string,
	path: string,
): string | null {
	const root = normalizePath(vault);
	let relative = normalizePath(path);
	if (
		relative.startsWith("/") ||
		/^[a-z]:\//i.test(relative) ||
		relative.startsWith("remote:")
	) {
		const prefix = `${root}/`;
		const windows = /^[a-z]:\//i.test(root) || root.startsWith("//");
		if (
			!(windows
				? relative.toLowerCase().startsWith(prefix.toLowerCase())
				: relative.startsWith(prefix))
		)
			return null;
		relative = relative.slice(prefix.length);
	}
	if (/^[a-z][a-z0-9+.-]*:/i.test(relative) || relative.includes("\0"))
		return null;
	const parts: string[] = [];
	for (const part of relative.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (!parts.length) return null;
			parts.pop();
		} else parts.push(part);
	}
	return parts.join("/") || null;
}

export function sidebarFileTarget(
	vault: string,
	path: string,
): SidebarFileTarget | null {
	const vaultRelPath = sidebarVaultRelative(vault, path);
	if (!vaultRelPath) return null;
	if (/\.pdf$/i.test(vaultRelPath)) return { kind: "pdf", vaultRelPath };
	if (isHtmlPath(vaultRelPath)) return { kind: "html", vaultRelPath };
	if (isMarkdownPath(vaultRelPath)) return { kind: "notes", vaultRelPath };
	if (isImagePath(vaultRelPath)) return { kind: "image", vaultRelPath };
	if (isResearchTablePath(vaultRelPath))
		return { kind: "research-table", vaultRelPath };
	if (isTextOpenable(vaultRelPath)) return { kind: "text", vaultRelPath };
	return null;
}

export function sidebarLauncherFileTarget(
	vault: string,
	path: string,
): SidebarFileTarget | null {
	const target = sidebarFileTarget(vault, path);
	return target && !isGeneratedTranslationPdf(target.vaultRelPath)
		? target
		: null;
}

export function sidebarPaperForPdf(
	path: string,
	paperFolders: string[] | null,
): string | null {
	const paper = paperDirFromPath(path, paperFolders);
	const canonical = paper && canonicalPaperPdfPath(paper);
	return canonical && normalizePath(path) === normalizePath(canonical)
		? paper
		: null;
}

type SidebarFileResult = SidebarFileTarget & { label: string };

/** Launcher picker surface: PDFs, Markdown notes, and HTML only. */
export function sidebarPickerFileTarget(
	vault: string,
	path: string,
): SidebarFileTarget | null {
	const target = sidebarLauncherFileTarget(vault, path);
	return target &&
		(target.kind === "pdf" || target.kind === "notes" || target.kind === "html")
		? target
		: null;
}

function sidebarPickerFileLabel(
	target: SidebarFileTarget,
	papers: ReadonlyMap<string, { title: string }>,
): string {
	const name = basenameOf(target.vaultRelPath);
	const paperTitle =
		target.kind === "pdf" || /^notes\.md$/i.test(name)
			? sidebarPaperTitle(target.vaultRelPath, papers)
			: undefined;
	return paperTitle || name;
}

export function sidebarPaperTitle(
	vaultRelPath: string,
	papers: ReadonlyMap<string, { title: string }>,
): string | undefined {
	for (
		let folder = dirnameOf(vaultRelPath);
		folder;
		folder = dirnameOf(folder)
	) {
		const title = papers.get(folder)?.title.trim();
		if (title) return title;
	}
	return undefined;
}

export function collectSidebarSearchFiles(
	tree: FileNode[],
	vault: string,
	papers: ReadonlyMap<string, { title: string }>,
): SidebarFileResult[] {
	const files: SidebarFileResult[] = [];
	const visit = (nodes: FileNode[]) => {
		for (const node of nodes) {
			if (node.kind === "directory") {
				if (node.children) visit(node.children);
			} else {
				const target = sidebarLauncherFileTarget(vault, node.path);
				if (!target) continue;
				files.push({
					...target,
					label: sidebarPickerFileLabel(target, papers),
				});
			}
		}
	};
	visit(tree);
	return files;
}

/**
 * Vault tree for the rail's files tab: keeps directories and the picker-openable
 * files they contain, drops everything else. A paper folder stays when it can
 * open its PDF or its main note, so the row is never a dead end.
 */
export function collectSidebarPickerTree(
	tree: FileNode[],
	vault: string,
): FileNode[] {
	const keep = (node: FileNode): FileNode | null => {
		if (node.kind === "file")
			return sidebarPickerFileTarget(vault, node.path) ? node : null;
		const paperChildren = node.children;
		if (paperChildren && isPaperDirectory(node.path, paperChildren)) {
			const hasOpenable = paperChildren.some(
				(child) =>
					child.kind === "file" &&
					Boolean(sidebarPickerFileTarget(vault, child.path)),
			);
			return hasOpenable ? node : null;
		}
		// Lazy shells carry `children: []` until expanded; keep them expandable.
		if (node.childrenPending || !node.children) return node;
		const children = node.children
			.map(keep)
			.filter((child): child is FileNode => Boolean(child));
		return children.length ? { ...node, children } : null;
	};
	return tree.map(keep).filter((node): node is FileNode => Boolean(node));
}

/**
 * Narrow the picker tree to files matching `query` (label or vault path), plus
 * the folders that lead to them. Paper rows match by paper title or folder.
 */
export function filterSidebarPickerTree(
	tree: FileNode[],
	vault: string,
	query: string,
	papers: ReadonlyMap<string, { title: string }>,
): FileNode[] {
	const trimmed = query.trim();
	if (!trimmed) return tree;
	const matches = (text: string) => fuzzyScore(trimmed, text) > 0;
	const keep = (node: FileNode): FileNode | null => {
		if (node.kind === "file") {
			const target = sidebarPickerFileTarget(vault, node.path);
			if (!target) return null;
			return matches(sidebarPickerFileLabel(target, papers)) ||
				matches(target.vaultRelPath)
				? node
				: null;
		}
		const relative = sidebarVaultRelative(vault, node.path);
		if (isPaperDirectory(node.path, node.children)) {
			const title = (relative && papers.get(relative)?.title.trim()) || "";
			return matches(title) || matches(node.name) || matches(relative ?? "")
				? node
				: null;
		}
		// Unknown children cannot be ruled out by the query; keep the shell.
		if (node.childrenPending) return node;
		const children = (node.children ?? [])
			.map(keep)
			.filter((child): child is FileNode => Boolean(child));
		return children.length ? { ...node, children } : null;
	};
	return tree.map(keep).filter((node): node is FileNode => Boolean(node));
}

export function rankSidebarSearchFiles(
	vault: string,
	query: string,
	files: readonly SidebarFileResult[],
	wikiHits: readonly WikiSearchCandidate[],
): SidebarFileResult[] {
	if (!query.trim()) return [];
	const results = new Map<string, { file: SidebarFileResult; score: number }>();
	const add = (file: SidebarFileResult, score: number) => {
		if (score > (results.get(file.vaultRelPath)?.score ?? 0)) {
			results.set(file.vaultRelPath, { file, score });
		}
	};
	for (const file of files) {
		add(
			file,
			Math.max(
				fuzzyScore(query, file.label),
				fuzzyScore(query, file.vaultRelPath),
			),
		);
	}
	for (const hit of wikiHits) {
		if (hit.kind !== "file") continue;
		const target = sidebarLauncherFileTarget(vault, hit.path);
		if (target) {
			const labelScore = fuzzyScore(query, hit.label);
			add({ ...target, label: hit.label }, Math.max(1, labelScore));
		}
	}
	const exact = sidebarLauncherFileTarget(vault, query);
	if (
		exact &&
		(results.has(exact.vaultRelPath) || !results.size || /[/\\]/.test(query))
	) {
		add(
			results.get(exact.vaultRelPath)?.file ?? {
				...exact,
				label: basenameOf(exact.vaultRelPath),
			},
			Number.POSITIVE_INFINITY,
		);
	}
	return [...results.values()]
		.sort((left, right) => right.score - left.score)
		.slice(0, 6)
		.map(({ file }) => file);
}

export function preferredPaperNotePath(notesPath: string): string {
	return resumePaperNote(notesPath, vaultStore.getState().tree) ?? notesPath;
}

export function currentSidebarPaperNotes(
	workspaceViewId?: string,
): string | undefined {
	const vault = getVaultPath();
	if (!vault) return;
	const visibleIds = dockHandle()?.visiblePanelIds();
	const focused =
		workspaceViewId && (!visibleIds || visibleIds.includes(workspaceViewId))
			? getTabs().find((tab) => tab.id === workspaceViewId)
			: undefined;
	const tab = focused ?? getActiveTab();
	const isPdf = tab?.mode === "pdf" || tab?.mode === "translation";
	if (tab && !isPdf && !tabIsPaperNoteDocument(tab)) return;
	const knownNotes =
		tab?.notesPath ??
		(tab?.paperMeta?.path ? notesPathForPaper(tab.paperMeta.path) : null);
	if (knownNotes) {
		const notePath =
			tab && tabIsPaperNoteDocument(tab) && tab.path
				? tab.path
				: preferredPaperNotePath(knownNotes);
		return sidebarVaultRelative(vault, notePath) ?? undefined;
	}
	const path = tab?.path;
	if (!path) return;
	const paper = paperDirFromPath(path, vaultStore.getState().paperFolders);
	if (!paper) return;
	const notesPath = preferredPaperNotePath(notesPathForPaper(paper));
	return sidebarVaultRelative(vault, notesPath) ?? undefined;
}

export async function sidebarPaperPdf(
	vault: string,
	paperPath: string,
): Promise<SidebarFileTarget | null> {
	const relative = sidebarVaultRelative(vault, paperPath);
	if (!relative) return null;
	await ensureLocalFsScope(vault);
	const pdf = await findLocalPdfPath(joinVaultPath(vault, relative));
	return pdf ? sidebarFileTarget(vault, pdf) : null;
}

export async function sidebarPdfPageCount(
	content: ArrayBuffer,
): Promise<number> {
	const { withBackgroundPdfDocument } = await import(
		"@/lib/pdf/background-engine"
	);
	return withBackgroundPdfDocument(
		{ id: crypto.randomUUID(), content: content.slice(0) },
		undefined,
		async (_engine, document) => document.pageCount,
	);
}

export async function restoreSidebarFile(
	vault: string,
	target: SidebarFileTarget,
): Promise<SidebarFileTarget | null> {
	const normalized = sidebarFileTarget(vault, target.vaultRelPath);
	if (normalized?.kind !== target.kind) return null;
	const restored = { ...target, vaultRelPath: normalized.vaultRelPath };
	const path = joinVaultPath(vault, normalized.vaultRelPath);
	if (isRemoteVaultHandle(vault)) return restored;
	try {
		await ensureLocalFsScope(vault);
		const exists = (await stat(normalizeLocalPath(path))).isFile;
		return exists ? restored : null;
	} catch (error) {
		return isPathMissingError(error) ? null : restored;
	}
}

export async function readSidebarFile(
	vault: string,
	target: SidebarFileTarget,
	{ allowMissingNotes = false }: { allowMissingNotes?: boolean } = {},
): Promise<SidebarFileData> {
	const normalized = sidebarFileTarget(vault, target.vaultRelPath);
	if (normalized?.kind !== target.kind)
		throw new Error(i18n.t("app:sidebarTabs.unsupportedFile"));
	const path = joinVaultPath(vault, normalized.vaultRelPath);
	await ensureLocalFsScope(vault);
	if (target.kind !== "html" && !isRemoteVaultHandle(vault)) {
		let entry = vault;
		for (const segment of normalized.vaultRelPath.split("/")) {
			entry = joinVaultPath(entry, segment);
			const info = await lstat(normalizeLocalPath(entry)).catch(
				(error: unknown) => {
					if (
						allowMissingNotes &&
						target.kind === "notes" &&
						entry === path &&
						isPathMissingError(error)
					)
						return null;
					throw error;
				},
			);
			if (!info) return { markdown: "" };
			if (info.isSymlink) {
				throw new Error(i18n.t("app:sidebarTabs.unsupportedFile"));
			}
		}
	}
	switch (target.kind) {
		case "html":
			return {
				htmlGrant: await callApiResult(() =>
					commands.htmlPreviewGrant({ path }),
				),
			};
		case "notes":
			try {
				return { markdown: await readVaultFile(path) };
			} catch (error) {
				if (allowMissingNotes && isPathMissingError(error))
					return { markdown: "" };
				throw error;
			}
		case "image": {
			return { imageBytes: await readVaultBytes(path) };
		}
		case "text":
		case "research-table":
			return { text: await readVaultFile(path) };
		case "pdf": {
			const bytes = await readVaultBytes(path);
			const buffer = bytes.buffer;
			return {
				pdfBytes:
					buffer instanceof ArrayBuffer &&
					bytes.byteLength === buffer.byteLength
						? buffer
						: new Uint8Array(bytes).buffer,
			};
		}
	}
}
