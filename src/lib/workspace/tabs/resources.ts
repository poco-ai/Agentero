import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { isZenVirtualPath } from "@/lib/agent/zen-path";
import { errorText } from "@/lib/core/error";
import { scheduleIdle } from "@/lib/core/idle";
import { matchesVault, normalizePath, toVaultRelative } from "@/lib/core/path";
import { enqueueTaskSettled } from "@/lib/jobs/tasks";
import {
	canAttemptPdfDownload,
	canonicalPaperPdfPath,
	detectPaperDirectory,
	findLocalPdfPath,
	getRemoteArxivPaperByPath,
	isPaperDirectory,
	isPaperNoteDocPath,
	isRemoteArxivPath,
	isUnderPaperAttachments,
	isUnderPapers,
	loadPaperMetadata,
	loadPaperOpenBundle,
	localFileToArrayBuffer,
	localImageToViewerSource,
	notesPathForPaper,
	type PaperMetadata,
	paperDirFromPath,
	paperRemoteAssetsFromMetadata,
	REMOTE_ARXIV_PREFIX,
	revokePdfViewerSource,
} from "@/lib/paper";
import { isLibraryVirtualPath, isTrashVirtualPath } from "@/lib/paper/api";
import { zoteroPreferredPdf } from "@/lib/paper/tags";
import { MAIN_ASK_PDF_KEY } from "@/lib/pdf/ask/types";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";
import {
	isPlazaVirtualPath,
	plazaSourceForPath,
	plazaTitleForPath,
} from "@/lib/plaza";
import {
	ensureLocalFsScope,
	type FileNode,
	isTextOpenable,
	joinVaultPath,
	readVaultFile,
	vaultFileExists,
	vaultPathExists,
	vaultPathKind,
} from "@/lib/vault";
import {
	basenameOf,
	normalizePathKey,
	treeFindNode,
	vaultRelativePath,
} from "@/lib/vault/path";
import { isPdfPath } from "@/lib/vault/path-kinds";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { readSeedCached } from "@/lib/vault/seed-cache";
import { currentVaultSession } from "@/lib/vault/store";
import { tabTitleForPath } from "@/lib/workspace/tabs/model";
import { paperNotePaneTitle } from "@/lib/workspace/tabs/notes-split";
import {
	type DocTab,
	NOTES_PLACEHOLDER,
	type TabResources,
} from "@/lib/workspace/tabs/types";
import {
	imageMimeFromPath,
	isViewerPath,
	paperBodyMode,
	preferredModeForPath,
	viewerModeSpec,
} from "@/lib/workspace/viewer";

function samePdfPath(
	a: string | null | undefined,
	b: string | null | undefined,
): boolean {
	if (!a || !b) return false;
	return normalizePathKey(a) === normalizePathKey(b);
}

const pdfAutoDownloadTried = new WeakMap<AbortSignal, Set<string>>();

/**
 * Open-paper reconcile (§7.4 入口②): ask the Host to backfill `PAPER.md`
 * (ParseBody) when this paper has a PDF but no TeX and no `PAPER.md`. The
 * CapsCache check is authoritative and the job is deduped by the JobCenter,
 * replacing the old client-side precheck + session-set.
 */
function reconcilePaperOnOpen(
	session: ReturnType<typeof currentVaultSession>,
	paperDir: string,
	vaultPath: string | null,
): void {
	if (!isTauri() || !vaultPath) return;
	const rel = toVaultRelative(vaultPath, paperDir)
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	if (!rel) return;
	// Host ParseBody/ParseRefs jobs; keep them off the PDF-open critical path.
	scheduleIdle(() => {
		if (!session.isActive() || !matchesVault(session.vaultPath, vaultPath))
			return;
		void callCommand(
			() => commands.jobReconcilePaper({ vaultPath, path: rel }),
			{ fallback: "paper reconcile failed" },
		).catch(() => undefined);
	});
}

/**
 * PDF for a paper tab: local file → auto-download if missing → remote pdf_url.
 * Avoids Tauri asset:// which PDF.js cannot XHR ("Unexpected server response (0)").
 *
 * `alreadyRead` reuses a buffer this load already took for the same path so a
 * second `localFileToArrayBuffer` does not run. `skipLocalSearch` is set when
 * the caller already listed the paper directory and found no PDF.
 */
async function resolvePaperPdfSource(
	session: ReturnType<typeof currentVaultSession>,
	paperDir: string,
	vaultPath: string | null,
	meta: PaperMetadata | null,
	remotePdf: string | null,
	alreadyRead?: { path: string; bytes: ArrayBuffer | null } | null,
	skipLocalSearch = false,
): Promise<{
	pdfUrl: string | null;
	pdfBytes: ArrayBuffer | null;
	didDownload: boolean;
}> {
	const reused = (path: string): ArrayBuffer | null | undefined => {
		if (!alreadyRead || !samePdfPath(alreadyRead.path, path)) return undefined;
		return alreadyRead.bytes;
	};

	if (!skipLocalSearch && session.isActive()) {
		const localPath = await findLocalPdfPath(paperDir);
		if (localPath && session.isActive()) {
			const cached = reused(localPath);
			const bytes =
				cached !== undefined ? cached : await localFileToArrayBuffer(localPath);
			if (bytes) return { pdfUrl: null, pdfBytes: bytes, didDownload: false };
			return { pdfUrl: remotePdf, pdfBytes: null, didDownload: false };
		}
	}

	if (!isTauri() || !vaultPath || !canAttemptPdfDownload(meta, remotePdf)) {
		return { pdfUrl: remotePdf, pdfBytes: null, didDownload: false };
	}

	const rel = toVaultRelative(vaultPath, paperDir)
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	const tried = pdfAutoDownloadTried.get(session.signal) ?? new Set<string>();
	if (
		!rel ||
		!session.isActive() ||
		!matchesVault(session.vaultPath, vaultPath) ||
		tried.has(rel)
	) {
		return { pdfUrl: remotePdf, pdfBytes: null, didDownload: false };
	}
	tried.add(rel);
	pdfAutoDownloadTried.set(session.signal, tried);

	let didDownload = false;
	try {
		// JobCenter `downloadAssets`: the Host runner downloads PDF/TeX and chains
		// the PAPER.md + layout follow-ups; progress/cancel ride the job contract.
		await enqueueTaskSettled({ kind: "downloadAssets", vaultPath, path: rel });
		didDownload = true;
	} catch {
		// fall through to remote
	}

	if (!session.isActive())
		return { pdfUrl: remotePdf, pdfBytes: null, didDownload };
	const after = await findLocalPdfPath(paperDir);
	if (after && session.isActive()) {
		const bytes = await localFileToArrayBuffer(after);
		if (bytes) return { pdfUrl: null, pdfBytes: bytes, didDownload };
	}
	return { pdfUrl: remotePdf, pdfBytes: null, didDownload };
}

/** Revoke blob: media sources held by a document panel (PDF + image). */
export function revokeTabMediaSources(
	tab: Pick<DocTab, "pdfUrl" | "imageUrl"> | null,
): void {
	if (!tab) return;
	if (tab.pdfUrl) revokePdfViewerSource(tab.pdfUrl);
	if (tab.imageUrl) revokePdfViewerSource(tab.imageUrl);
}

/**
 * Resolve everything a tab needs to render (paper metadata, local/remote PDF,
 * HTML URL, image blob, NOTES seed, initial view mode, plain-file text).
 */
export async function loadTabResources(
	path: string,
	vaultPath: string | null,
	tree: FileNode[],
	paperFolders: string[],
): Promise<TabResources> {
	const session = currentVaultSession();
	if (isTrashVirtualPath(path)) {
		return {
			kind: "trash",
			title: "Recycle Bin",
			mode: "markdown",
			paperMeta: null,
			pdfUrl: null,
			htmlUrl: null,
			imageUrl: null,
			notesPath: null,
			notesSeed: "",
			markdownSeed: "",
			loaded: true,
		};
	}
	if (isLibraryVirtualPath(path)) {
		return {
			kind: "library",
			title: "Library",
			mode: "markdown",
			paperMeta: null,
			pdfUrl: null,
			htmlUrl: null,
			imageUrl: null,
			notesPath: null,
			notesSeed: "",
			markdownSeed: "",
			loaded: true,
		};
	}
	// Zen is a virtual Agent workspace: no filesystem probe.
	if (isZenVirtualPath(path)) {
		return {
			kind: "zen",
			title: i18n.t("sidebar:zen.title"),
			mode: "markdown",
			paperMeta: null,
			pdfUrl: null,
			htmlUrl: null,
			imageUrl: null,
			notesPath: null,
			notesSeed: "",
			markdownSeed: "",
			loaded: true,
		};
	}
	// Plaza is virtual and remote-only: never probe the filesystem for it.
	if (isPlazaVirtualPath(path)) {
		return {
			kind: "plaza",
			title: plazaTitleForPath(path),
			mode: "markdown",
			paperMeta: null,
			pdfUrl: null,
			htmlUrl: plazaSourceForPath(path)?.url ?? null,
			imageUrl: null,
			notesPath: null,
			notesSeed: "",
			markdownSeed: "",
			loaded: true,
		};
	}

	// Remote arXiv preview: read from in-memory metadata, never touch disk.
	if (isRemoteArxivPath(path)) {
		const meta = getRemoteArxivPaperByPath(path);
		if (!meta) {
			return {
				kind: "paper",
				title: i18n.t("app:labels.remoteArxiv"),
				mode: "markdown",
				paperMeta: null,
				pdfUrl: null,
				htmlUrl: null,
				imageUrl: null,
				notesPath: null,
				notesSeed: "",
				markdownSeed: "",
				loaded: true,
				error: i18n.t("app:errors.remotePaperUnavailable"),
			};
		}
		const { pdfUrl, htmlUrl } = paperRemoteAssetsFromMetadata(meta);
		const mode = paperBodyMode(Boolean(pdfUrl), htmlUrl);
		return {
			kind: "paper",
			title: meta.title || path.slice(REMOTE_ARXIV_PREFIX.length),
			mode,
			paperMeta: meta,
			pdfUrl,
			pdfBytes: null,
			htmlUrl,
			imageUrl: null,
			notesPath: null,
			notesSeed: "",
			markdownSeed: "",
			loaded: true,
		};
	}

	// Restored tabs load concurrently with the tree on startup; ensure the
	// vault dir is in the fs-plugin scope before any read (see ensureLocalFsScope).
	await ensureLocalFsScope(vaultPath);

	const treeNode = treeFindNode(tree, path);
	const entryKind = treeNode ? treeNode.kind : await vaultPathKind(path);
	const trimmedPath = path.replace(/[\\/]+$/, "");
	let paperDir: string | null = null;
	if (entryKind === "directory") {
		if (
			(treeNode?.kind === "directory" &&
				isPaperDirectory(path, treeNode.children)) ||
			(paperFolders.length > 0 &&
				normalizePathKey(paperDirFromPath(path, paperFolders) ?? "") ===
					normalizePathKey(trimmedPath)) ||
			(!treeNode && (await detectPaperDirectory(trimmedPath)))
		) {
			paperDir = trimmedPath;
		}
	} else {
		paperDir = paperDirFromPath(path, paperFolders);
		// A filename alone must not start paper analysis in a loose PDF's folder.
		if (
			paperDir &&
			!paperFolders.length &&
			isPdfPath(path) &&
			!(await detectPaperDirectory(paperDir))
		) {
			paperDir = null;
		}
		if (!paperDir && entryKind === null && (await detectPaperDirectory(path))) {
			paperDir = trimmedPath;
		}
	}

	// Non-paper directory (org folder under papers/, notes/, etc.) → scoped library.
	// Tree may be empty during tab restore before refreshTree completes: fall back to
	// "not an openable file" only when disk entry kind could not be determined.
	// Outside `papers/` any extension-bearing path is a plain-text fallback file;
	// extension-less names stay directory-suspect for that restore race.
	const looksLikeOpenableFile =
		isViewerPath(path) ||
		isTextOpenable(path) ||
		(!isUnderPapers(path) && /\.[^\\/]+$/.test(path));
	if (
		!paperDir &&
		(entryKind === "directory" ||
			(entryKind === null && !looksLikeOpenableFile))
	) {
		return {
			kind: "library",
			title: treeNode?.name || basenameOf(path),
			mode: "markdown",
			paperMeta: null,
			pdfUrl: null,
			htmlUrl: null,
			imageUrl: null,
			notesPath: null,
			notesSeed: "",
			markdownSeed: "",
			loaded: true,
		};
	}

	if (paperDir) {
		const notesPath = notesPathForPaper(paperDir);
		const openingPaperRoot =
			normalizePathKey(path) === normalizePathKey(paperDir);
		// Bytes already taken for one path during this load. A later read of
		// the same path (bundle pdfPath vs the clicked file) reuses them.
		let readPdf: { path: string; bytes: ArrayBuffer | null } | null = null;
		const readLocalPdfOnce = async (
			absPath: string,
		): Promise<ArrayBuffer | null> => {
			if (!session.isActive()) return null;
			if (readPdf && samePdfPath(readPdf.path, absPath)) return readPdf.bytes;
			const bytes = await localFileToArrayBuffer(absPath);
			readPdf = { path: absPath, bytes };
			return bytes;
		};
		const loadPaperPdf = async (
			localPdfPath: string | null,
			remotePdf: string | null,
			pdfMeta: PaperMetadata | null,
		) => {
			if (localPdfPath) {
				const bytes = await readLocalPdfOnce(localPdfPath);
				if (bytes) {
					return {
						pdfUrl: null as string | null,
						pdfBytes: bytes,
						didDownload: false,
					};
				}
			}
			// No bytes yet. Search again only when a path was reported: a stale
			// bundle path may have vanished and still need a download. A probe
			// that already listed an empty directory skips that second listing.
			return resolvePaperPdfSource(
				session,
				paperDir,
				vaultPath,
				pdfMeta,
				remotePdf,
				readPdf,
				localPdfPath === null,
			);
		};

		/**
		 * Offline snapshot written by an HTML import, beside NOTES.md. Local
		 * vaults only: remote sessions do not store page snapshots.
		 */
		const probeHtmlArchive = async (): Promise<string | null> => {
			if (!isTauri() || !vaultPath || isRemoteVaultHandle(vaultPath)) {
				return null;
			}
			const archivePath = joinVaultPath(paperDir, "webpage.html");
			try {
				return (await vaultFileExists(archivePath)) ? archivePath : null;
			} catch {
				return null;
			}
		};

		const probeOpenState = async () => {
			const bundle = await loadPaperOpenBundle(paperDir, vaultPath);
			const meta =
				bundle?.paper ?? (await loadPaperMetadata(paperDir, vaultPath));
			const { pdfUrl: remotePdf, htmlUrl } =
				paperRemoteAssetsFromMetadata(meta);
			// The paper body prefers its local snapshot over the remote page.
			const htmlArchivePath = openingPaperRoot
				? await probeHtmlArchive()
				: null;
			// Existence only — notes, HTML, and other non-PDF tabs must not
			// pull the main PDF into memory and then drop it. List the
			// directory only when bundle.pdfPath is absent and this open
			// still has to tell PDF from HTML, read a PDF, or decide the retry.
			let localPdfPath = bundle?.pdfPath ?? null;
			const needsLocalPdf =
				openingPaperRoot ||
				(!openingPaperRoot &&
					viewerModeSpec(preferredModeForPath(path)).resource === "pdf") ||
				(!remotePdf && !htmlUrl && (!bundle || !meta));
			if (!localPdfPath && needsLocalPdf && session.isActive()) {
				localPdfPath = await findLocalPdfPath(paperDir);
			}
			return {
				bundle,
				meta,
				htmlUrl,
				htmlArchivePath,
				remotePdf,
				localPdfPath,
			};
		};

		let open = await probeOpenState();
		// Startup race: the paper exists on disk, yet neither the catalog bundle
		// nor metadata resolved — the Host was likely still opening the vault
		// (fs scope / catalog not ready yet). Hydration runs exactly once, so a
		// miss here would stick; one delayed re-probe heals the tab instead.
		if (
			!open.remotePdf &&
			!open.localPdfPath &&
			!open.htmlUrl &&
			(!open.bundle || !open.meta) &&
			isTauri() &&
			vaultPath
		) {
			await new Promise((resolve) => setTimeout(resolve, 1200));
			if (session.isActive()) open = await probeOpenState();
		}

		const { bundle, meta, htmlUrl, htmlArchivePath, remotePdf, localPdfPath } =
			open;
		// Open-paper reconcile (§7.4 入口②): backfill PAPER.md (ParseBody) and
		// references (ParseRefs) as needed. Idempotent — the JobCenter dedupes
		// jobs, so this is safe even right after a download.
		reconcilePaperOnOpen(session, paperDir, vaultPath);
		if (openingPaperRoot) {
			// Path or file existence picks PDF vs HTML before any byte read. An
			// archived snapshot also renders as HTML when the remote URL is gone.
			const preferred = zoteroPreferredPdf(meta?.tags ?? []);
			const mode = paperBodyMode(
				Boolean(localPdfPath || remotePdf || preferred),
				htmlUrl,
				Boolean(htmlArchivePath),
			);
			let pdfUrl: string | null = null;
			let pdfBytes: ArrayBuffer | null = null;
			let didDownload = false;
			let sourcePdfKey: string = MAIN_ASK_PDF_KEY;
			if (viewerModeSpec(mode).resource === "pdf") {
				if (preferred) {
					pdfBytes = await readLocalPdfOnce(joinVaultPath(paperDir, preferred));
					if (pdfBytes?.byteLength) sourcePdfKey = preferred;
				}
				if (!pdfBytes?.byteLength) {
					const loaded = await loadPaperPdf(localPdfPath, remotePdf, meta);
					pdfUrl = loaded.pdfUrl;
					pdfBytes = loaded.pdfBytes;
					didDownload = loaded.didDownload;
				}
			}
			return {
				kind: "paper",
				title: meta?.title || basenameOf(paperDir),
				mode,
				paperMeta: meta,
				pdfUrl,
				pdfBytes,
				sourcePdfKey,
				htmlUrl,
				htmlArchivePath,
				imageUrl: null,
				notesPath,
				notesSeed: "",
				markdownSeed: "",
				loaded: true,
				didDownloadAssets: didDownload,
			};
		}

		// A directory inside a paper folder (figures/, data/…) is not an
		// openable file — scoped library, never an empty Markdown editor.
		if (
			entryKind === "directory" ||
			(entryKind === null && !looksLikeOpenableFile)
		) {
			return {
				kind: "library",
				title: treeNode?.name || basenameOf(path),
				mode: "markdown",
				paperMeta: null,
				pdfUrl: null,
				htmlUrl: null,
				imageUrl: null,
				notesPath: null,
				notesSeed: "",
				markdownSeed: "",
				loaded: true,
			};
		}

		// A file inside a paper folder (e.g. NOTES.md, a nested PDF, or figure).
		// The resource strategy comes from the mode registry (viewer/index.ts).
		// PDF bytes are read only when this file's resource is pdf.
		const mode = preferredModeForPath(path);
		const isNotes = normalizePath(path) === normalizePath(notesPath);
		// Any other root-level document of the paper is a note the notes column
		// can show; name it after the paper column it belongs to.
		const isPaperNote = !isNotes && isPaperNoteDocPath(path, paperDir);
		let pdfUrl: string | null = null;
		let pdfBytes: ArrayBuffer | null = null;
		let sourcePdfKey: string | undefined;
		let requestedPdfKey: string | undefined;
		let didDownload = false;
		let imageUrl: string | null = null;
		let markdownSeed = "";
		let notesSeed = "";
		let notesMissing = false;
		let error: string | undefined;

		switch (viewerModeSpec(mode).resource) {
			case "pdf": {
				sourcePdfKey = MAIN_ASK_PDF_KEY;
				// Prefer the exact file the user clicked (may differ from canonical {id}.pdf).
				// When it is bundle.pdfPath, read that path once — readLocalPdfOnce
				// returns the buffer if this load already took it.
				const bundlePath = bundle?.pdfPath ?? null;
				if (bundlePath && samePdfPath(path, bundlePath)) {
					const loaded = await loadPaperPdf(bundlePath, remotePdf, meta);
					pdfUrl = loaded.pdfUrl;
					pdfBytes = loaded.pdfBytes;
					didDownload = loaded.didDownload;
					break;
				}
				const mainPdfPath = localPdfPath ?? canonicalPaperPdfPath(paperDir);
				const fileKey = samePdfPath(path, mainPdfPath)
					? MAIN_ASK_PDF_KEY
					: (vaultRelativePath(paperDir, path) ?? MAIN_ASK_PDF_KEY);
				const exact = await readLocalPdfOnce(path);
				if (exact) {
					sourcePdfKey = fileKey;
					pdfBytes = exact;
					pdfUrl = null;
					break;
				}
				// An appendix is a different document: showing the main PDF in
				// its place would put citations on the wrong pages.
				if (isUnderPaperAttachments(path, paperDir)) {
					sourcePdfKey = fileKey;
					error = i18n.t("app:errors.pdfReadFailed", {
						name: basenameOf(path),
					});
					break;
				}
				if (fileKey !== MAIN_ASK_PDF_KEY) requestedPdfKey = fileKey;
				if (localPdfPath && !samePdfPath(localPdfPath, path)) {
					const loaded = await loadPaperPdf(localPdfPath, remotePdf, meta);
					pdfUrl = loaded.pdfUrl;
					pdfBytes = loaded.pdfBytes;
					didDownload = loaded.didDownload;
				} else if (!localPdfPath) {
					const loaded = await loadPaperPdf(null, remotePdf, meta);
					pdfUrl = loaded.pdfUrl;
					pdfBytes = loaded.pdfBytes;
					didDownload = loaded.didDownload;
				} else {
					pdfUrl = remotePdf;
				}
				break;
			}
			case "image": {
				imageUrl = await localImageToViewerSource(
					path,
					imageMimeFromPath(path),
				);
				if (!imageUrl) {
					return {
						kind: "file",
						title: basenameOf(path),
						mode: "image",
						paperMeta: meta,
						pdfUrl: null,
						pdfBytes: null,
						htmlUrl,
						imageUrl: null,
						notesPath,
						notesSeed: "",
						markdownSeed: "",
						loaded: true,
						didDownloadAssets: false,
						error: "cannotPreview",
					};
				}
				break;
			}
			case "markdown": {
				if (isNotes) {
					try {
						notesSeed = await readSeedCached(path);
					} catch (e) {
						if (await vaultPathExists(path).catch(() => true)) {
							error = errorText(e);
						} else {
							notesMissing = true;
							notesSeed = NOTES_PLACEHOLDER;
						}
					}
				} else if (isTextOpenable(path)) {
					try {
						markdownSeed = await readVaultFile(path);
					} catch {
						// Leave the editor empty when the file cannot be read.
					}
				}
				break;
			}
			case "html": {
				// Local `.html` is served by the `agentero-html` scheme from
				// `tab.path`. The paper's remote `htmlUrl` stays on the paper
				// body tab and is not reused as this file's preview.
				break;
			}
			case "text": {
				// Unreachable inside papers/: the path fallback for this domain is
				// markdown, never the CodeMirror text editor.
				break;
			}
		}

		return {
			kind: "file",
			title:
				isNotes || isPaperNote
					? paperNotePaneTitle(path, notesPath, meta)
					: tabTitleForPath(path),
			mode,
			paperMeta: meta,
			pdfUrl,
			pdfBytes,
			sourcePdfKey,
			requestedPdfKey,
			htmlUrl,
			imageUrl,
			notesPath,
			notesSeed,
			notesMissing,
			markdownSeed,
			loaded: true,
			didDownloadAssets: didDownload,
			error,
		};
	}

	// Plain file, not under a paper folder (vault root, notes/, etc.).
	// The resource strategy comes from the mode registry (viewer/index.ts).
	const mode = preferredModeForPath(path);
	const base = {
		kind: "file" as const,
		title: tabTitleForPath(path),
		mode,
		paperMeta: null,
		pdfUrl: null as string | null,
		pdfBytes: null as ArrayBuffer | null,
		htmlUrl: null as string | null,
		imageUrl: null as string | null,
		notesPath: null,
		notesSeed: "",
		markdownSeed: "",
		loaded: true as const,
	};

	switch (viewerModeSpec(mode).resource) {
		case "pdf": {
			const pdfBytes = await localFileToArrayBuffer(path);
			if (!pdfBytes) {
				return { ...base, error: "cannotPreview" };
			}
			return { ...base, pdfBytes };
		}
		case "image": {
			const imageUrl = await localImageToViewerSource(
				path,
				imageMimeFromPath(path),
			);
			if (!imageUrl) {
				return { ...base, error: "cannotPreview" };
			}
			return { ...base, imageUrl };
		}
		case "text": {
			// CodeMirror plain-text fallback (Papers 外未知/文本扩展名). Unlike the
			// Markdown editor this accepts any extension — the text editor is the
			// catch-all viewer, so no isTextOpenable gate here.
			try {
				const textSeed = await readVaultFile(path);
				return { ...base, textSeed };
			} catch (e) {
				return { ...base, error: errorText(e) };
			}
		}
		case "html": {
			// Local `.html` is previewed from `path` via `agentero-html`.
			return base;
		}
		case "markdown": {
			if (!isTextOpenable(path)) {
				return { ...base, error: "cannotPreview" };
			}
			try {
				const markdownSeed = await readSeedCached(path);
				return { ...base, markdownSeed };
			} catch (e) {
				return {
					...base,
					error: errorText(e),
				};
			}
		}
	}
}

/** Whether the tab's active view exposes the side NOTES column. */
