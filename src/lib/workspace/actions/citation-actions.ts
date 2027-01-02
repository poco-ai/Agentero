/**
 * PDF / Agent citation resolution, evidence links, HTML preview links, and graph navigation.
 */

import { commands, type Json } from "@/generated/bindings";
import i18n from "@/i18n";
import type { CitationTarget } from "@/lib/agent/api";
import { resolvePdfCitation } from "@/lib/agent/api";
import {
	cleanCitationHref,
	isAgentCitationHref,
	rewriteCitationHrefToPdf,
} from "@/lib/agent/citation-href";
import { errorText } from "@/lib/core/error";
import {
	basenameOf,
	dirnameOf,
	matchesVault,
	normalizePath,
	normalizeSlashes,
} from "@/lib/core/path";
import {
	detectPaperDirectory,
	isUnderPaperAttachments,
	localFileToArrayBuffer,
	paperDirFromPath,
} from "@/lib/paper";
import { layoutKindFromCitationFragment } from "@/lib/pdf/layout/store";
import {
	adoptPdfNavigationKey,
	beginPdfNavigation,
	cancelPdfNavigation,
	completePdfNavigation,
	isCurrentPdfNavigation,
	type PdfNavigationIntent,
	type PdfNavigationRegion,
} from "@/lib/pdf/pending-pdf-page";
import { callCommandResult } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { joinVaultPath, vaultPathExists, vaultRelativePath } from "@/lib/vault";
import { isPdfPath } from "@/lib/vault/path-kinds";
import {
	getVaultPath,
	vaultLoadGeneration,
	vaultStore,
} from "@/lib/vault/store";
import { normalizeVaultRel } from "@/lib/wiki";
import { resolveAgentReference } from "@/lib/workspace/agent-reference";
import { openPaper, openPath, openTab } from "@/lib/workspace/navigation";
import { openWebLink } from "@/lib/workspace/open-web-link";
import { currentWindowLabel, getTabs } from "@/lib/workspace/store";
import { findCanonicalTab } from "@/lib/workspace/tabs";
import { tryOpenWritingSource } from "@/lib/workspace/tex/editor-navigation";

function canonicalTabId(path: string): string | null {
	return findCanonicalTab(getTabs(), path)?.id ?? null;
}

/**
 * If `href` carries a PDF citation fragment (`#page=` / `#section=` / …),
 * open via the shared citation jumper. Returns true when handled.
 */
export function tryOpenCitationHref(href: string): boolean {
	const trimmed = cleanCitationHref(href);
	if (!trimmed) return false;
	const rewritten = rewriteCitationHrefToPdf(trimmed);
	if (!isAgentCitationHref(trimmed) && !isAgentCitationHref(rewritten)) {
		return false;
	}
	openCitation(trimmed);
	return true;
}

/** Open a vault-relative path from backlinks (e.g. `notes/idea.md`). */
export function openVaultRel(rel: string): void {
	if (tryOpenCitationHref(rel)) return;
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("app:errors.openVaultForLinks"));
		return;
	}
	const clean = normalizeVaultRel(rel);
	openPath(joinVaultPath(vaultPath, clean));
}

/** POSIX `/…` or Windows `C:/…` path (callers normalize backslashes first). */
function isAbsoluteLocalPath(value: string): boolean {
	return value.startsWith("/") || /^[a-z]:\//i.test(value);
}

/**
 * True when `target` is a relative/absolute Vault path ending in `.html`.
 *
 * Absolute paths are accepted here; {@link openHtmlPreviewLink} still checks
 * that they live inside the active Vault. Agents routinely emit absolute
 * `/Users/.../report.html` links, and rejecting them silently did nothing.
 */
export function isLocalHtmlLink(target: string): boolean {
	const value = normalizeSlashes(target.trim().replace(/^<|>$/g, ""));
	if (!value || value.startsWith("#") || value.startsWith("//")) return false;
	// A Windows drive (`C:/…`) looks like a URL scheme; keep it local.
	if (!isAbsoluteLocalPath(value) && /^[a-z][a-z0-9+.-]*:/i.test(value)) {
		return false;
	}
	return /\.html?($|[?#])/i.test(value);
}

/**
 * Resolve `rel` against the directory of `fromFile` (CommonMark link rules).
 * `..` may climb, but never past the path root.
 */
function resolveLinkRelativeTo(fromFile: string, rel: string): string {
	let parent = dirnameOf(fromFile);
	for (const segment of rel.split(/[\\/]+/)) {
		if (!segment || segment === ".") continue;
		if (segment === "..") {
			const next = dirnameOf(parent);
			if (next) parent = next;
			continue;
		}
		parent = joinVaultPath(parent, segment);
	}
	return parent;
}

function decodeLinkPath(rel: string): string {
	try {
		return decodeURIComponent(rel);
	} catch {
		return rel;
	}
}

/**
 * Open a local HTML file in a right-side split (#825).
 *
 * Relative destinations resolve against the source note first (as the Host
 * wiki resolver does for Markdown), then against the Vault root. `fromFile`
 * is null for chat links, which carry no source document. Absolute paths must
 * be inside the Vault; anything else is left to the caller.
 */
export async function openHtmlPreviewLink(
	source: string,
	fromFile?: string | null,
): Promise<boolean> {
	const trimmed = cleanCitationHref(source).trim();
	if (!isLocalHtmlLink(trimmed)) return false;
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("app:errors.openVaultForLinks"));
		return false;
	}
	const rel = decodeLinkPath(trimmed.split(/[?#]/, 1)[0]);
	const candidates: string[] = [];
	if (isAbsoluteLocalPath(normalizeSlashes(rel))) {
		const vaultRel = vaultRelativePath(vaultPath, rel);
		if (vaultRel === null) return false;
		candidates.push(joinVaultPath(vaultPath, vaultRel));
	} else {
		if (fromFile) candidates.push(resolveLinkRelativeTo(fromFile, rel));
		candidates.push(joinVaultPath(vaultPath, normalizeVaultRel(rel)));
	}

	let target = candidates[0];
	for (const candidate of candidates) {
		try {
			if (await vaultPathExists(candidate)) {
				target = candidate;
				break;
			}
		} catch {
			// Browser preview has no filesystem; fall through to the first candidate.
			break;
		}
	}
	openTab(target, {
		preferMode: "html",
		placement: { direction: "right", referencePanelId: null },
	});
	return true;
}

/** Graph: paper NOTES / paper folder → open paper (PDF + Notes). */
export function openGraphPath(rel: string): void {
	if (tryOpenCitationHref(rel)) return;
	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("app:errors.openVaultForGraph"));
		return;
	}
	const clean = normalizeVaultRel(rel);
	const candidate = joinVaultPath(vaultPath, clean);
	// paperFolders are absolute paths from the file tree
	const paperAbs = paperDirFromPath(
		candidate,
		vaultStore.getState().paperFolders,
	);
	if (paperAbs) {
		openPaper(paperAbs);
		return;
	}
	// Collapsed graph node may already be the paper folder rel path
	void (async () => {
		if (await detectPaperDirectory(candidate)) {
			openPaper(candidate);
			return;
		}
		openVaultRel(clean);
	})();
}

/** Queue the latest resolved citation until the source viewer's layout is ready. */
export function scheduleCitationJump(
	paperAbs: string,
	target: CitationTarget,
	intent?: PdfNavigationIntent,
): void {
	const key = canonicalTabId(paperAbs) ?? normalizePath(paperAbs);
	const resolved = intent ?? beginPdfNavigation(key);
	completePdfNavigation(resolved, citationNavigationTarget(target));
}

export function citationNavigationTarget(target: CitationTarget) {
	return {
		page: target.pageIndex + 1,
		region: {
			id: target.regionId,
			pageIndex: target.pageIndex,
			bbox: target.bbox,
			kind: layoutKindFromCitationFragment(target.fragment),
		},
	};
}

/** Match the Host's positive, one-based u32 page number. */
function citationPage(fragment: string): number | null {
	const match = /^page=(\+?\d+)$/.exec(fragment);
	const page = match ? Number(match[1]) : 0;
	return page >= 1 && page <= 0xffffffff ? page : null;
}

/** Short category toast for a failed citation resolve (e.g. figure / section). */
export function citationResolveFailedMessage(source: string): string {
	const hash = source.indexOf("#");
	const frag = hash >= 0 ? source.slice(hash + 1) : "";
	const key = (frag.split("=")[0] ?? "").toLowerCase();
	switch (key) {
		case "figure":
			return i18n.t("agent:citation.figureNotFound", { source });
		case "section":
			return i18n.t("agent:citation.sectionNotFound", { source });
		case "table":
			return i18n.t("agent:citation.tableNotFound", { source });
		case "algorithm":
			return i18n.t("agent:citation.algorithmNotFound", { source });
		case "formula":
			return i18n.t("agent:citation.formulaNotFound", { source });
		case "page":
			return citationPage(frag)
				? i18n.t("agent:citation.pageNotFound", { source })
				: i18n.t("agent:citation.invalidPage", { source });
		case "region":
			return i18n.t("agent:citation.regionNotFound", { source });
		default:
			return i18n.t("agent:citation.resolveFailed", { source });
	}
}

/**
 * Standalone and attachment PDFs navigate by file. Check the page before
 * switching tabs, then let the viewer apply the jump when its layout is ready.
 */
async function openPdfPageCitation(
	vaultPath: string,
	full: string,
	citation: string,
	fragment: string,
	inferredPaper: string | null,
	region?: PdfNavigationRegion,
): Promise<void> {
	if (!fragment.startsWith("page=")) {
		notifyError(
			i18n.t("agent:citation.attachmentPageOnly", { source: citation }),
		);
		return;
	}
	const page = citationPage(fragment);
	if (!page) {
		notifyError(citationResolveFailedMessage(citation));
		return;
	}
	const generation = vaultLoadGeneration();
	const sameVault = () =>
		vaultLoadGeneration() === generation &&
		matchesVault(getVaultPath(), vaultPath);
	const readFailed = () =>
		i18n.t("app:errors.pdfReadFailed", { name: basenameOf(full) });
	// Reserve now: a later click on the same PDF must win over this read.
	let intent = beginPdfNavigation(canonicalTabId(full) ?? normalizePath(full));
	const canOpen = () => {
		if (!isCurrentPdfNavigation(intent)) return false;
		if (sameVault()) return true;
		cancelPdfNavigation(intent);
		return false;
	};
	const fail = (message: string) => {
		if (!canOpen()) return;
		cancelPdfNavigation(intent);
		notifyError(message);
	};
	// With an empty paper index, a loose PDF under papers/ also looks like
	// a main paper. Verify that guess before opening its parent directory.
	if (inferredPaper) {
		const found = await detectPaperDirectory(inferredPaper);
		if (!canOpen()) return;
		if (found)
			return openPaperCitation(
				vaultPath,
				inferredPaper,
				citation,
				intent,
				region,
			);
	}
	const bytes = await localFileToArrayBuffer(full);
	if (!canOpen()) return;
	if (!bytes) return fail(readFailed());
	let pageCount: number;
	try {
		const { pdfPageCountFromBytes } = await import(
			"@/lib/pdf/background-engine"
		);
		pageCount = await pdfPageCountFromBytes(bytes);
	} catch (e) {
		console.warn("count PDF pages failed", e);
		return fail(readFailed());
	}
	if (page > pageCount) {
		return fail(i18n.t("agent:citation.pageOutOfRange", { page, pageCount }));
	}
	if (!canOpen()) return;
	openPath(full);
	const opened = canonicalTabId(full);
	if (opened) intent = adoptPdfNavigationKey(intent, opened);
	completePdfNavigation(
		intent,
		region?.pageIndex === page - 1 ? { page, region } : { page },
	);
}

/** Apply a revision-checked CLI evidence locator to the appropriate viewer. */
export function evidenceLinkFragment(locator: Json) {
	const loc =
		locator && typeof locator === "object" && !Array.isArray(locator)
			? locator
			: {};
	const key = [
		"region",
		"page",
		...(typeof loc.line_from === "number" ? [] : ["section"]),
	].find((k) => loc[k] != null);
	return {
		fragment: key ? `${key}=${encodeURIComponent(String(loc[key]))}` : "",
		line: loc.line_from,
	};
}

export async function openEvidenceLocation(
	path: string,
	locator: Json,
): Promise<void> {
	const { fragment, line } = evidenceLinkFragment(locator);
	if (fragment) {
		openCitation(`${path}#${fragment}`);
		return;
	}
	openVaultRel(path);
	const vault = getVaultPath();
	if (typeof line !== "number" || !vault) return;
	const abs = joinVaultPath(vault, path);
	if (/\.(tex|bib|cls|sty|bst)$/i.test(path)) {
		const { navigateTexSource } = await import(
			"@/lib/workspace/tex/editor-navigation"
		);
		navigateTexSource(abs, line);
	} else if (/\.(md|mdx|markdown)$/i.test(path)) {
		const { markdownEditorFor } = await import(
			"@/lib/workspace/viewer/markdown-editor-registry"
		);
		for (let i = 0; i < 60; i++) {
			if (getVaultPath() !== vault) return;
			const tab = findCanonicalTab(getTabs(), abs);
			const handle = markdownEditorFor(tab?.id);
			if (handle?.revealLine?.(line)) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		if (getVaultPath() === vault)
			notifyError(
				i18n.t("agent:citation.resolveFailed", {
					source: `${path}#line=${line}`,
				}),
			);
	} else {
		const { editorLintStore, pendingEditorLineJump } = await import(
			"@/lib/tex/editor-lint-bridge"
		);
		const current = editorLintStore.getState().current;
		if (current?.path === abs) current.jumpToLine(line);
		else pendingEditorLineJump.setState({ path: abs, line });
	}
}

/**
 * Open a citation link from agent output.
 *
 * Plain vault paths open as documents. Links that point at a paper file and
 * carry a `#section=`, `#figure=`, `#page=`, or `#region=` fragment resolve
 * the fragment on the Host and jump the PDF viewer to the cited location.
 */
export function openCitation(
	source: string,
	region?: PdfNavigationRegion,
): void {
	const reference = resolveAgentReference(source, getVaultPath());
	if (!reference) return;
	if (reference.kind === "evidence") {
		const href = reference.href;
		const vault = getVaultPath();
		if (!vault) {
			notifyError(i18n.t("app:errors.openVaultForLinks"));
			return;
		}
		if (isTauri() && currentWindowLabel().startsWith("feature-")) {
			void callCommandResult(() => commands.workspaceOpenSource(vault, href))
				.then((result) => {
					if (result.status === "error") notifyError(errorText(result.error));
				})
				.catch((err) => notifyError(errorText(err)));
			return;
		}
		void callCommandResult(() => commands.agentResolveEvidence(vault, href))
			.then((res) => {
				if (res.status === "error") throw new Error(res.error.message);
				if (vault === getVaultPath())
					return openEvidenceLocation(res.data[0], res.data[1]);
			})
			.catch((err) => notifyError(errorText(err)));
		return;
	}
	if (reference.kind === "web") {
		openWebLink(reference.href);
		return;
	}
	const path = reference.vaultRelPath;
	const fragment = reference.fragment;
	const citation = reference.href;
	// Local HTML opens in the built-in viewer beside the active pane (#825).
	if (isLocalHtmlLink(path)) {
		void openHtmlPreviewLink(path);
		return;
	}

	if (tryOpenWritingSource(path, fragment)) return;
	if (!fragment) {
		// Prefer opening the paper unit for PDF paths; plain notes still use graph open.
		if (isPdfPath(path)) {
			const vaultPath = getVaultPath();
			if (vaultPath) {
				const full = joinVaultPath(vaultPath, path);
				const paperAbs =
					paperDirFromPath(full, vaultStore.getState().paperFolders) ?? null;
				if (isUnderPaperAttachments(full, paperAbs)) {
					openPath(full);
					return;
				}
				if (paperAbs) {
					openPaper(paperAbs);
					return;
				}
			}
		}
		openGraphPath(path);
		return;
	}

	const vaultPath = getVaultPath();
	if (!vaultPath) {
		notifyError(i18n.t("app:errors.openVaultForGraph"));
		return;
	}

	const full = joinVaultPath(vaultPath, path);
	const { paperFolders } = vaultStore.getState();
	const paperAbs = paperDirFromPath(full, paperFolders);
	if (isPdfPath(full)) {
		const attachment = isUnderPaperAttachments(full, paperAbs);
		if (
			attachment ||
			(fragment.startsWith("page=") && (!paperAbs || !paperFolders.length))
		) {
			void openPdfPageCitation(
				vaultPath,
				full,
				citation,
				fragment,
				attachment ? null : paperAbs,
				region,
			);
			return;
		}
	}

	if (paperAbs) {
		openPaperCitation(vaultPath, paperAbs, citation, undefined, region);
		return;
	}
	// Reserve before detection as well: A/B clicks can resolve out of order.
	const intent = beginPdfNavigation(normalizePath(full));
	void detectPaperDirectory(full).then((found) => {
		if (!isCurrentPdfNavigation(intent)) return;
		if (found) {
			openPaperCitation(vaultPath, full, citation, intent);
			return;
		}
		cancelPdfNavigation(intent);
		notifyError(citationResolveFailedMessage(citation));
	});
}

function openPaperCitation(
	vaultPath: string,
	paperAbs: string,
	citation: string,
	reserved?: PdfNavigationIntent,
	region?: PdfNavigationRegion,
): void {
	openPaper(paperAbs);
	const opened = canonicalTabId(paperAbs) ?? normalizePath(paperAbs);
	const intent = reserved
		? adoptPdfNavigationKey(reserved, opened)
		: beginPdfNavigation(opened);
	void resolvePdfCitation(vaultPath, citation)
		.then((target) => {
			if (region?.pageIndex === target.pageIndex) {
				completePdfNavigation(intent, { page: target.pageIndex + 1, region });
			} else scheduleCitationJump(paperAbs, target, intent);
		})
		.catch((e) => {
			if (!isCurrentPdfNavigation(intent)) return;
			cancelPdfNavigation(intent);
			notifyError(citationResolveFailedMessage(citation));
			console.warn("resolve citation failed", e);
		});
}
