/**
 * In-text citation / internal PDF link behaviour for the EmbedPDF viewer:
 * activating a link (GoTo destination → scroll, URI → preferred browser) and the
 * hover reference card.
 *
 * The card shows the reference a citation points at. Resolution order:
 * 1. Unambiguous dest coordinate → key (hyperref `cite.<bibtexKey>` /XYZ).
 * 2. Link annotation rect → dest key (`mk:ref12`) when ACS `/FitR`
 *    bibliography entries collide on one page.
 * 3. Key → sidecar via `rawKey`, or ACS `mk:refN` → `id: "ref-N"`.
 * Links that cannot be resolved show nothing.
 *
 * Its own hook because the preview is a self-contained hover state machine —
 * a short hide delay lets the pointer travel from the link into the card.
 * Nothing else in the viewer reads it.
 *
 * The per-page link hit-target map (`citationLinks` in the highlights cluster)
 * is *not* owned here: it is a by-product of the annotation rebuild, so it
 * stays with its single writer and is passed straight into the page layers.
 */

import {
	type PdfDocumentObject,
	type PdfEngine,
	type PdfLinkAnnoObject,
	PdfZoomMode,
} from "@embedpdf/models";
import type { useAnnotationCapability } from "@embedpdf/plugin-annotation/react";
import type { useDocumentManagerCapability } from "@embedpdf/plugin-document-manager/react";
import {
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	pageElByIndex,
	rectBottomCenterScreen,
} from "@/components/viewer/pdf/coords";
import { EPHEMERAL_PREVIEW_HIDE_MS } from "@/components/viewer/pdf/floating-hover";
import { useStickyHoverHide } from "@/components/viewer/pdf/hooks/use-sticky-hover-hide";
import { getLinkDestination } from "@/components/viewer/pdf/layers/citation-links";
import type {
	CitationPreviewState,
	ScreenPoint,
} from "@/components/viewer/pdf/types";
import { useVaultStore } from "@/hooks/use-app-stores";
import { useCitationImport } from "@/hooks/use-citation-import";
import { usePaperRefsSidecar } from "@/hooks/use-paper-refs-sidecar";
import { usePapersOrgFolders } from "@/hooks/use-papers-org-folders";
import { errorText } from "@/lib/core/error";
import { lookupSubmit } from "@/lib/paper/import-actions";
import type { Citation } from "@/lib/paper/refs";
import {
	type CitationDestKeyMap,
	type CitationDestPoint,
	type CitationLinkKeyList,
	citationDestKey,
	citationRefNumber,
	citationSidecarKeysForDest,
	destinationInPageBox,
	expandCitationLinkCluster,
	matchCitationLinkKey,
	type PageOrigin,
} from "@/lib/pdf/citation-dest-keys";
import { schedulePdfDestMapsBuild } from "@/lib/pdf/citation-dest-map";
import type { JumpDestPoint } from "@/lib/pdf/jump-highlight";
import type { PageTextRect } from "@/lib/pdf/link-text";
import {
	textReferenceForLink,
	textReferenceLink,
} from "@/lib/pdf/text-reference-link";
import {
	type BibliographyEntry,
	bibliographyEntries,
	detectTextReferences,
	matchTextReference,
	REFERENCE_HEADING,
	referenceLines,
	referenceRectsOverlap,
} from "@/lib/pdf/text-references";
import { notifyError } from "@/lib/platform/notify";
import { type LinkModifiers, openWebLink } from "@/lib/workspace/open-web-link";

type AnnotationCapabilityProvides = ReturnType<
	typeof useAnnotationCapability
>["provides"];

const EMPTY_PAGE_ORIGINS: readonly PageOrigin[] = [];

export type UsePdfCitationsOptions = {
	pageTextRects?: ReadonlyMap<number, readonly PageTextRect[]>;
	nativeCitationLinks?: ReadonlyMap<number, PdfLinkAnnoObject[]>;
	engineRef?: RefObject<PdfEngine | null>;
	docCapRef?: RefObject<
		ReturnType<typeof useDocumentManagerCapability>["provides"]
	>;
	docId: string;
	/** EmbedPDF capability; owned by `PdfViewerInner` (plugin context). */
	annotationCap: AnnotationCapabilityProvides;
	hostRef: RefObject<HTMLDivElement | null>;
	/** Current zoom, mirrored so the preview anchor never re-creates handlers. */
	zoomRef: RefObject<number>;
	/** Vault root; with `paperPath` enables sidecar-backed preview matching. */
	vaultPath: string | null;
	/** Vault-relative paper folder of the open PDF, or null when not a paper. */
	paperPath: string | null;
	/** Absolute paper folder; used to read PDF bytes for the cite-key map. */
	paperAbsPath: string | null;
	/**
	 * PDF bytes the viewer already holds (`tab.pdfBytes`). Reused (copied) by
	 * the cite-key map build so opening a paper never reads the PDF twice.
	 */
	sourceBytes?: ArrayBuffer | null;
	/**
	 * True for remote arXiv papers with no local sidecar. Enables citation-link
	 * previews from the PDF alone and shows an import-to-library surface.
	 */
	isRemotePaper?: boolean;
	/**
	 * Identifier used by the remote-paper import surface. Usually the arXiv
	 * abs/source URL.
	 */
	importIdentifier?: string;
	/**
	 * Fired when a citation card is about to show. Used by the viewer to clear
	 * sibling ephemeral overlays (crossref preview).
	 */
	onPreviewShow?: () => void;
	/**
	 * Jump-back pairing (#505): read the viewport right before an internal
	 * link navigates, then commit only when it actually did. URI links never
	 * commit, so external opens do not pollute the origin stack.
	 */
	onBeforeInternalJump?: () => void;
	/**
	 * Fired with the destination anchor when a link actually navigated, in
	 * page-box space (see `destinationInPageBox`).
	 */
	onInternalJump?: (target: {
		pageIndex: number;
		pdfX: number | null;
		pdfY: number;
		isCitation?: boolean;
	}) => void;
};

export type PdfCitations = {
	citationLinks: Map<number, PdfLinkAnnoObject[]>;
	citationPreview: CitationPreviewState | null;
	cancelCitationHide: () => void;
	scheduleCitationHide: () => void;
	/** Keep the card open while the pointer is over it (or the import menu). */
	markCitationHoverEnter: () => void;
	/** Drop the preview immediately (overlay exclusivity / suppress). */
	clearCitationPreview: () => void;
	handleCitationLinkActivate: (
		link: PdfLinkAnnoObject,
		event?: LinkModifiers,
	) => void;
	handleCitationLinkHover: (
		link: PdfLinkAnnoObject | null,
		clientPoint?: ScreenPoint | null,
	) => void;
	/** True when this link resolves to at least one known citation in the sidecar. */
	hasCitationMatch: (link: PdfLinkAnnoObject) => boolean;
	/** Library-import surface for the hover card; null when not a vault paper. */
	citationImport: {
		folders: string[];
		lastImportParentDir: string;
		importingId: string | null;
		importCitation: (citation: Citation, parentDir: string) => void;
	} | null;
	/** Visible-box origins. Empty until the destination map has been parsed. */
	pageOrigins: readonly PageOrigin[];
	/** Citation destination anchors on a page, shifted into visible-box space. */
	getPageCitationDestPoints: (pageIndex: number) => readonly JumpDestPoint[];
};

/**
 * Match a PDF destination key to a sidecar citation. Hyperref keys hit
 * `rawKey`; ACS `mk:refN` hits sidecar `id: "ref-N"` (no rawKey on S2 parses).
 */
function findCitationByDestKey(
	destKey: string,
	citations: Citation[],
): Citation | undefined {
	const candidates = new Set(citationSidecarKeysForDest(destKey));
	return citations.find(
		(citation) =>
			(citation.rawKey != null && candidates.has(citation.rawKey)) ||
			candidates.has(citation.id),
	);
}

function resolveDestKeys(
	keys: readonly string[],
	citations: Citation[],
): Citation[] {
	const out: Citation[] = [];
	const seen = new Set<string>();
	for (const key of keys) {
		const matched = findCitationByDestKey(key, citations);
		if (!matched || seen.has(matched.id)) continue;
		seen.add(matched.id);
		out.push(matched);
	}
	return out;
}

function dedupeCitations(citations: Citation[]): Citation[] {
	return [...new Map(citations.map((c) => [c.id, c])).values()];
}

function isTextRangeRef(link: PdfLinkAnnoObject): boolean {
	const textReference = textReferenceForLink(link);
	return Boolean(textReference?.numbers && textReference.numbers.length > 1);
}

function overlapArea(
	a: PdfLinkAnnoObject["rect"],
	b: PdfLinkAnnoObject["rect"],
): number {
	const w =
		Math.min(a.origin.x + a.size.width, b.origin.x + b.size.width) -
		Math.max(a.origin.x, b.origin.x);
	const h =
		Math.min(a.origin.y + a.size.height, b.origin.y + b.size.height) -
		Math.max(a.origin.y, b.origin.y);
	return w > 0 && h > 0 ? w * h : 0;
}

type CitationResolution = {
	matched: Citation[];
	resolvedByPdf: boolean;
};

/**
 * Which reference(s) a citation link points at.
 * Contiguous numeric ranges (`[1-4]`, ACS `14-18`) expand to the whole range.
 * Non-range links prefer the PDF's own exact GoTo destination / link-rect key
 * before falling back to text heuristics (#1536).
 */
function resolveCitationDetails(
	link: PdfLinkAnnoObject,
	destKeys: CitationDestKeyMap | null,
	citationLinks: CitationLinkKeyList | null,
	citations: Citation[],
): CitationResolution {
	const textReference = textReferenceForLink(link);
	if (textReference && isTextRangeRef(link)) {
		const group = matchTextReference(textReference, citations);
		if (group.length > 0) {
			return { matched: dedupeCitations(group), resolvedByPdf: false };
		}
	}

	const destination = getLinkDestination(link.target);
	const exactDestKey = destination
		? destKeys?.get(citationDestKey(destination.pageIndex, destination.pdfY))
		: undefined;
	const clusterKeys = expandCitationLinkCluster(
		citationLinks,
		link.pageIndex,
		link.rect,
	);
	if (clusterKeys.length > 1) {
		const out = resolveDestKeys(clusterKeys, citations);
		if (out.length > 0) return { matched: out, resolvedByPdf: true };
	}
	if (exactDestKey) {
		const matched = findCitationByDestKey(exactDestKey, citations);
		if (matched) return { matched: [matched], resolvedByPdf: true };
	}
	if (clusterKeys.length > 0) {
		const out = resolveDestKeys(clusterKeys, citations);
		if (out.length > 0) return { matched: out, resolvedByPdf: true };
	} else {
		const byLink = matchCitationLinkKey(
			citationLinks,
			link.pageIndex,
			link.rect,
		);
		if (byLink) {
			const matched = findCitationByDestKey(byLink, citations);
			if (matched) return { matched: [matched], resolvedByPdf: true };
		}
	}

	if (textReference) {
		const group = matchTextReference(textReference, citations);
		if (group.length > 0) {
			return { matched: dedupeCitations(group), resolvedByPdf: false };
		}
	}
	return { matched: [], resolvedByPdf: false };
}

function resolveCitations(
	link: PdfLinkAnnoObject,
	destKeys: CitationDestKeyMap | null,
	citationLinks: CitationLinkKeyList | null,
	citations: Citation[],
): Citation[] {
	return resolveCitationDetails(link, destKeys, citationLinks, citations)
		.matched;
}

/** Build a minimal read-only Citation from a PDF destination key. */
function remoteCitationFromDestKey(key: string, index: number): Citation {
	const refNum = citationRefNumber(key);
	return {
		id: `remote-${key}`,
		rawKey: key,
		display: refNum != null ? `[${refNum}]` : `[${index + 1}]`,
		metadata: {},
		source: "pdf",
		status: "unresolved",
	};
}

/**
 * Fill in read-only citations for a remote paper when there is no parsed
 * sidecar. Uses the in-text link order when available, falling back to the
 * unique dest-key map entries.
 */
function buildRemoteCitations(
	destKeys: CitationDestKeyMap | null,
	citationLinks: CitationLinkKeyList | null,
): Citation[] {
	const seen = new Set<string>();
	const keys: string[] = [];
	const pushKey = (key: string) => {
		if (!key || seen.has(key)) return;
		seen.add(key);
		keys.push(key);
	};
	for (const link of citationLinks ?? []) {
		pushKey(link.key);
	}
	for (const key of destKeys?.values() ?? []) {
		pushKey(key);
	}
	return keys.map((key, index) => remoteCitationFromDestKey(key, index));
}

export function usePdfCitations({
	pageTextRects,
	nativeCitationLinks,
	engineRef,
	docCapRef,
	docId,
	annotationCap,
	hostRef,
	zoomRef,
	vaultPath,
	paperPath,
	paperAbsPath,
	sourceBytes = null,
	isRemotePaper = false,
	importIdentifier,
	onPreviewShow,
	onBeforeInternalJump,
	onInternalJump,
}: UsePdfCitationsOptions): PdfCitations {
	const citationLinks = useMemo(() => {
		const result = new Map(nativeCitationLinks);
		for (const [page, rects] of pageTextRects ?? []) {
			const native = nativeCitationLinks?.get(page) ?? [];
			const detected = detectTextReferences(rects);
			// Native targets retain navigation. Attach only the best-overlapping
			// single item or contiguous range; uncovered parts get new hit areas.
			const annotated = native.map((link) => {
				let best = null as (typeof detected)[number] | null;
				let bestArea = 0;
				for (const candidate of detected) {
					const area = overlapArea(candidate.rect, link.rect);
					if (area > bestArea) {
						bestArea = area;
						best = candidate;
					}
				}
				return best ? { ...link, textReference: best } : link;
			});
			result.set(page, [
				...annotated,
				...detected
					.flatMap((reference) => {
						let fragments = [reference.rect];
						for (const link of native)
							fragments = fragments.flatMap((rect) => {
								if (!referenceRectsOverlap(rect, link.rect)) return [rect];
								const left = rect.origin.x,
									right = left + rect.size.width;
								const cutLeft = Math.max(left, link.rect.origin.x),
									cutRight = Math.min(
										right,
										link.rect.origin.x + link.rect.size.width,
									);
								return [
									[left, cutLeft],
									[cutRight, right],
								]
									.filter(([a, b]) => b - a > 0.5)
									.map(([a, b]) => ({
										origin: { x: a, y: rect.origin.y },
										size: { width: b - a, height: rect.size.height },
									}));
							});
						return fragments.map((rect) => ({ reference, rect }));
					})
					.map(({ reference, rect }, index) =>
						textReferenceLink(reference, page, index, rect),
					),
			]);
		}
		return result;
	}, [nativeCitationLinks, pageTextRects]);
	const bibliographyRef = useRef<{
		document: PdfDocumentObject;
		promise: Promise<BibliographyEntry[]>;
	} | null>(null);
	const hoverRequestRef = useRef(0);
	const loadBibliography = useCallback((): Promise<BibliographyEntry[]> => {
		const document = docCapRef?.current?.getDocument(docId),
			engine = engineRef?.current;
		if (!document || !engine) return Promise.resolve([]);
		if (bibliographyRef.current?.document === document)
			return bibliographyRef.current.promise;
		const promise = (async () => {
			const pages: { pageIndex: number; rects: readonly PageTextRect[] }[] = [];
			for (let i = document.pages.length - 1; i >= 0; i--) {
				if (docCapRef?.current?.getDocument(docId) !== document) return [];
				const page = document.pages[i];
				const rects =
					pageTextRects?.get(i) ??
					(await engine.getPageTextRects(document, page).toPromise());
				pages.unshift({ pageIndex: i, rects });
				if (
					referenceLines(rects).some((line) =>
						REFERENCE_HEADING.test(line.glyphs.map((g) => g.ch).join("")),
					)
				)
					break;
			}
			return bibliographyEntries(pages);
		})();
		bibliographyRef.current = { document, promise };
		promise.catch(() => {
			if (bibliographyRef.current?.promise === promise)
				bibliographyRef.current = null;
		});
		return promise;
	}, [docId, docCapRef, engineRef, pageTextRects]);
	const onPreviewShowRef = useRef(onPreviewShow);
	onPreviewShowRef.current = onPreviewShow;
	const onBeforeInternalJumpRef = useRef(onBeforeInternalJump);
	onBeforeInternalJumpRef.current = onBeforeInternalJump;
	const onInternalJumpRef = useRef(onInternalJump);
	onInternalJumpRef.current = onInternalJump;
	const [citationPreview, setCitationPreview] =
		useState<CitationPreviewState | null>(null);
	const hideCitationPreview = useCallback(() => setCitationPreview(null), []);
	/**
	 * Leave link / card. Delay so the pointer can bridge into the card; never
	 * dismiss while the card (or its import menu) is still hovered / focused.
	 */
	const {
		hoverSurfaceRef: citationHoverSurfaceRef,
		cancelHide: cancelCitationHide,
		markHoverEnter: markCitationHoverEnter,
		scheduleHide: scheduleCitationHide,
	} = useStickyHoverHide({
		delayMs: EPHEMERAL_PREVIEW_HIDE_MS,
		hide: hideCitationPreview,
	});
	const { sidecar, setSidecar } = usePaperRefsSidecar(vaultPath, paperPath);
	/** Mirrored so the hover callback identity does not change per sidecar load. */
	const citationsRef = useRef(sidecar?.citations ?? []);
	citationsRef.current = sidecar?.citations ?? [];

	// ---- Library import (shared with the References panel) ----
	const localImport = useCitationImport(vaultPath, paperPath, setSidecar);

	// Remote papers have no sidecar, so the import surface imports the current
	// paper rather than an individual citation.
	const tree = useVaultStore((s) => s.tree);
	const remoteFolders = usePapersOrgFolders(vaultPath, tree);
	const [remoteImportingId, setRemoteImportingId] = useState<string | null>(
		null,
	);
	const remoteImportCitation = useCallback(
		async (_citation: Citation, parentDir: string) => {
			if (!importIdentifier || remoteImportingId) return;
			setRemoteImportingId(_citation.id);
			try {
				await lookupSubmit([importIdentifier], { parentDir });
			} catch (error) {
				notifyError(errorText(error));
			} finally {
				setRemoteImportingId(null);
			}
		},
		[importIdentifier, remoteImportingId],
	);

	const citationImport = useMemo(() => {
		if (vaultPath && paperPath) {
			return {
				folders: localImport.folders,
				lastImportParentDir: localImport.lastImportParentDir,
				importingId: localImport.importingId,
				importCitation: localImport.importCitation,
			};
		}
		if (isRemotePaper && vaultPath && importIdentifier) {
			return {
				folders: remoteFolders,
				lastImportParentDir: "papers",
				importingId: remoteImportingId,
				importCitation: remoteImportCitation,
			};
		}
		return null;
	}, [
		vaultPath,
		paperPath,
		isRemotePaper,
		importIdentifier,
		localImport,
		remoteFolders,
		remoteImportingId,
		remoteImportCitation,
	]);

	/** hyperref `cite.<key>` destinations of the open PDF, by destination coords. */
	const destKeyMapRef = useRef<CitationDestKeyMap | null>(null);
	/**
	 * Link annotation rect → citation dest key. Used when ACS `/FitR`
	 * bibliography destinations collide and the coord map is empty.
	 */
	const citationLinksRef = useRef<CitationLinkKeyList | null>(null);
	/** Raw PDF anchor points for bibliography entries on each page. */
	const citationDestPointsRef = useRef<readonly CitationDestPoint[]>([]);
	/** Visible page box origins; the jump flash is drawn in page space. */
	const pageOriginsRef = useRef<readonly PageOrigin[] | null>(null);
	const [pageOrigins, setPageOrigins] =
		useState<readonly PageOrigin[]>(EMPTY_PAGE_ORIGINS);
	/** Mirrored so a late bytes prop never re-triggers the build effect. */
	const sourceBytesRef = useRef<ArrayBuffer | null>(sourceBytes);
	sourceBytesRef.current = sourceBytes;
	useEffect(() => {
		destKeyMapRef.current = null;
		citationLinksRef.current = null;
		citationDestPointsRef.current = [];
		pageOriginsRef.current = null;
		setPageOrigins(EMPTY_PAGE_ORIGINS);
		const canBuildLocal = Boolean(paperAbsPath);
		const canBuildRemote = isRemotePaper && sourceBytesRef.current;
		if (!canBuildLocal && !canBuildRemote) return;
		// Deferred to idle, parsed in a worker, memoized per PDF — the build
		// never blocks the open-PDF critical path (hover previews simply do not
		// resolve until the map is ready).
		return schedulePdfDestMapsBuild({
			paperAbsPath,
			documentId: docId,
			viewerBytes: () => sourceBytesRef.current,
			warnLabel: "citation dest key map failed",
			onMaps: (maps) => {
				destKeyMapRef.current = maps.cites;
				citationLinksRef.current = maps.citationLinks;
				citationDestPointsRef.current = maps.citationDestPoints;
				pageOriginsRef.current = maps.pageOrigins;
				setPageOrigins(maps.pageOrigins);
				if (isRemotePaper) {
					citationsRef.current = buildRemoteCitations(
						maps.cites,
						maps.citationLinks,
					);
				}
			},
		});
	}, [paperAbsPath, isRemotePaper, docId]);

	const getPageCitationDestPoints = useCallback(
		(pageIndex: number): readonly JumpDestPoint[] => {
			const origins = pageOriginsRef.current;
			const out: JumpDestPoint[] = [];
			for (const point of citationDestPointsRef.current) {
				if (point.pageIndex !== pageIndex) continue;
				const shifted = destinationInPageBox(point, origins);
				out.push({ pdfX: shifted.pdfX, pdfY: shifted.pdfY });
			}
			return out;
		},
		[],
	);

	// Reset the hover preview when the active PDF document changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: docId is the effect trigger, not a value read inside the effect.
	useEffect(() => {
		citationHoverSurfaceRef.current = false;
		hoverRequestRef.current++;
		setCitationPreview(null);
	}, [docId]);

	const clearCitationPreview = useCallback(() => {
		hoverRequestRef.current++;
		cancelCitationHide();
		citationHoverSurfaceRef.current = false;
		setCitationPreview(null);
	}, [cancelCitationHide, citationHoverSurfaceRef]);

	/** GoTo/destination → smooth scroll (annotation plugin); URI → browser. */
	const handleCitationLinkActivate = useCallback(
		(link: PdfLinkAnnoObject, event?: LinkModifiers) => {
			const reference = textReferenceForLink(link);
			if (reference && !link.target) {
				// Text-only links have no author-provided destination. Resolve the actual
				// bibliography marker before navigating; figure links remain previews.
				if (!reference.label)
					void loadBibliography()
						.then((entries) => {
							const matched = matchTextReference(
								reference,
								entries.map((e) => e.citation),
							);
							const entry = entries.find(
								(e) => e.citation.id === matched[0]?.id,
							);
							const document = docCapRef?.current?.getDocument(docId),
								page = entry && document?.pages[entry.pageIndex];
							if (!entry || !page || !annotationCap) return;
							onBeforeInternalJumpRef.current?.();
							const pdfY = page.size.height - entry.rect.origin.y;
							annotationCap
								.navigateTarget(
									{
										type: "destination",
										destination: {
											pageIndex: entry.pageIndex,
											zoom: {
												mode: PdfZoomMode.XYZ,
												params: { x: entry.rect.origin.x, y: pdfY, zoom: 0 },
											},
											view: [],
										},
									},
									docId,
								)
								.toPromise()
								.then((result) => {
									if (result.outcome !== "navigated") return;
									clearCitationPreview();
									onInternalJumpRef.current?.({
										pageIndex: entry.pageIndex,
										pdfX: entry.rect.origin.x,
										pdfY,
										isCitation: true,
									});
								})
								.catch(() => {});
						})
						.catch(() => {});
				return;
			}
			const target = link.target;
			if (!target || !annotationCap) return;
			// Capture the pre-jump position before the scroll starts.
			onBeforeInternalJumpRef.current?.();
			const destination = getLinkDestination(target);
			annotationCap
				.navigateTarget(target, docId)
				.toPromise()
				.then((result) => {
					if (result.outcome === "uri") {
						openWebLink(result.uri, event);
						return;
					}
					if (result.outcome === "navigated") {
						// The page scrolled the link out from under the stationary
						// pointer, so no pointerleave will ever fire — drop the card
						// here or it lingers over the destination (#528).
						clearCitationPreview();
						if (destination) {
							const isCitation = Boolean(
								destKeyMapRef.current?.has(
									citationDestKey(destination.pageIndex, destination.pdfY),
								) ||
									matchCitationLinkKey(
										citationLinksRef.current,
										link.pageIndex,
										link.rect,
									) ||
									(reference && !reference.label),
							);
							onInternalJumpRef.current?.({
								...destinationInPageBox(destination, pageOriginsRef.current),
								isCitation,
							});
						}
					}
				})
				.catch(() => {});
		},
		[annotationCap, docId, clearCitationPreview, loadBibliography, docCapRef],
	);

	const handleCitationLinkHover = useCallback(
		(link: PdfLinkAnnoObject | null, clientPoint?: ScreenPoint | null) => {
			const request = ++hoverRequestRef.current;
			if (!link) {
				// Delay so the pointer can bridge into the card (import menu,
				// external links, scrolling a multi-entry list).
				scheduleCitationHide();
				return;
			}
			const reference = textReferenceForLink(link);
			const details = resolveCitationDetails(
				link,
				destKeyMapRef.current,
				citationLinksRef.current,
				citationsRef.current,
			);
			const { matched, resolvedByPdf } = details;
			const isRange = isTextRangeRef(link);
			const hasMissingMember =
				isRange &&
				Boolean(
					reference?.numbers?.some(
						(number) =>
							!matchTextReference(
								{ ...reference, numbers: [number] },
								citationsRef.current,
							).length,
					),
				);
			// Skip bibliography text fallback when the PDF's own destination already
			// resolved unambiguously (#1536).
			const needsFallback =
				Boolean(reference) &&
				!reference?.label &&
				!isRemotePaper &&
				((isRange && hasMissingMember) ||
					(!resolvedByPdf && matched.length === 0));
			if (needsFallback && reference) {
				void loadBibliography()
					.then((entries) => {
						if (hoverRequestRef.current !== request) return;
						const local = matchTextReference(reference, citationsRef.current);
						const fallback = matchTextReference(
							reference,
							entries.map((e) => e.citation),
						).filter(
							(c) =>
								!local.some((known) =>
									known.display
										? known.display === c.display
										: known.raw === c.raw,
								),
						);
						const complete = dedupeCitations([...local, ...fallback]);
						if (!complete.length) return;
						const pageEl = pageElByIndex(hostRef.current, link.pageIndex);
						if (!pageEl) return;
						cancelCitationHide();
						citationHoverSurfaceRef.current = true;
						onPreviewShowRef.current?.();
						setCitationPreview({
							screen:
								clientPoint ??
								rectBottomCenterScreen(pageEl, link.rect, zoomRef.current || 1),
							matched: complete,
						});
					})
					.catch(() => {});
			}
			if (matched.length === 0) {
				scheduleCitationHide();
				return;
			}
			cancelCitationHide();
			// Treat show as an active hover surface so a mount-under-cursor
			// (which skips pointerenter) does not auto-close.
			citationHoverSurfaceRef.current = true;
			const pageEl = pageElByIndex(hostRef.current, link.pageIndex);
			if (!pageEl) return;
			onPreviewShowRef.current?.();
			const zoom = zoomRef.current && zoomRef.current > 0 ? zoomRef.current : 1;
			const screen =
				clientPoint ?? rectBottomCenterScreen(pageEl, link.rect, zoom);
			setCitationPreview({
				screen,
				matched,
			});
		},
		[
			isRemotePaper,
			loadBibliography,
			scheduleCitationHide,
			cancelCitationHide,
			hostRef,
			zoomRef,
			citationHoverSurfaceRef,
		],
	);

	const hasCitationMatch = useCallback(
		(link: PdfLinkAnnoObject) =>
			resolveCitations(
				link,
				destKeyMapRef.current,
				citationLinksRef.current,
				citationsRef.current,
			).length > 0,
		[],
	);

	// Clean up the citation preview hide timer when the document changes or unmounts.
	// biome-ignore lint/correctness/useExhaustiveDependencies: docId is the effect trigger, not a value read inside the effect.
	useEffect(
		() => () => {
			cancelCitationHide();
		},
		[docId, cancelCitationHide],
	);

	return {
		citationLinks,
		citationPreview,
		cancelCitationHide,
		scheduleCitationHide,
		markCitationHoverEnter,
		clearCitationPreview,
		handleCitationLinkActivate,
		handleCitationLinkHover,
		hasCitationMatch,
		citationImport,
		pageOrigins,
		getPageCitationDestPoints,
	};
}
