/**
 * Highlights (划词高亮/批注) for the EmbedPDF viewer. Highlights are *not* an
 * app-side overlay: they are real PDF annotations owned by EmbedPDF's annotation
 * plugin and persisted to `marks/annotations.json`, so this cluster is the whole
 * bridge between that plugin scope and the React tree.
 *
 * It owns three derived states that share exactly one writer — `rebuildHighlights`,
 * which runs once per coalesced annotation-event burst (a batch import emits
 * one event per annotation):
 * - `highlights`: the view models published to the annotations panel;
 * - `highlightAnchors`: normalized 0–1 rects for gutter-pin placement, computed
 *   here (where the raw objects and page sizes are already in hand) so pin
 *   geometry never reads plugin state during render;
 * - `citationLinks`: the per-page link map, a by-product of the same walk over
 *   the tracked annotation list (consumed by {@link usePdfCitations}).
 *
 * Its own hook because plugin ownership is the boundary: import/migrate-on-open,
 * the event subscription and the debounced export are one lifecycle, while every
 * reader (page layers, pins, annotations panel, imperative handle) only needs the
 * resulting arrays.
 */

import { useCapability } from "@embedpdf/core/react";
import type {
	PdfHighlightAnnoObject,
	PdfLinkAnnoObject,
	PdfUnderlineAnnoObject,
} from "@embedpdf/models";
import { PdfAnnotationSubtype } from "@embedpdf/models";
import type {
	AnnotationEvent,
	AnnotationTransferItem,
} from "@embedpdf/plugin-annotation/react";
import type { useDocumentManagerCapability } from "@embedpdf/plugin-document-manager/react";
import type { FormattedSelection } from "@embedpdf/plugin-selection/react";
import {
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { isLinkObject } from "@/components/viewer/pdf/layers/citation-links";
import type { PdfViewerProps } from "@/components/viewer/pdf/types";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import {
	adoptionTombstone,
	applyNativeAdoption,
	dedupeAnnotationItems,
	filterAnnotationItemsForPdf,
	mergeAdoptionTombstones,
	nativeAdoptionKey,
	planAnnotationItemImport,
	shouldRecordAnnotationEvent,
	stampAnnotationSourcePdfKey,
} from "@/lib/pdf/highlight/annotation-items";
import type { PdfAnnotationPlugin } from "@/lib/pdf/highlight/annotation-plugin";
import {
	ANNOTATIONS_FILE,
	highlightViewFromObject,
	isLiveAnnotation,
	isTextMarkupObject,
	loadAnnotationItems,
	mergeAnnotationItems,
} from "@/lib/pdf/highlight/annotation-store";
import {
	applyAnnotationMutation,
	enqueueAnnotationSave,
	mergeAnnotationSnapshot,
	publishAnnotationMutation,
	subscribeAnnotationPeer,
} from "@/lib/pdf/highlight/annotation-sync";
import { createAnnotationDeleteQueue } from "@/lib/pdf/highlight/delete-queue";
import {
	createAnnotationHistoryReplay,
	type PdfHistoryPlugin,
} from "@/lib/pdf/highlight/history";
import { migrateHighlightMarks } from "@/lib/pdf/highlight/migrate-marks";
import {
	type HighlightColor,
	highlightOpacityForColor,
	normalizeHighlightColor,
	SENTENCE_HINT_OPACITY,
} from "@/lib/pdf/highlight/palette";
import type {
	HighlightCustom,
	PdfHighlight,
	PdfTextMarkupKind,
} from "@/lib/pdf/highlight/types";
import type { VisibleSelectionPage } from "@/lib/pdf/layout/visible-selection-rects";
import type { NormalizedRect } from "@/lib/pdf/selection";
import { marksDir } from "@/lib/pdf/selection";
import { deleteMarkFile } from "@/lib/pdf/selection/marks-io";
import { MAIN_PDF_KEY } from "@/lib/pdf/source-pdf";
import { notifyError } from "@/lib/platform/notify";
import { listenVaultFileChangedGated } from "@/lib/vault/file-change-gate";
import { joinVaultPath, normalizePathKey } from "@/lib/vault/path";

/** Coalesce annotation bursts (drag-create, multi-page highlight) into one export. */
const HIGHLIGHT_SAVE_DEBOUNCE_MS = 600;

/** One CLI invocation can append several highlights; coalesce the watcher burst. */
const ANNOTATIONS_REIMPORT_BURST_MS = 200;

/** The viewer registers {@link PdfAnnotationPlugin}, which extends upstream's. */
type AnnotationCapabilityProvides = ReturnType<
	typeof useCapability<PdfAnnotationPlugin>
>["provides"];

type DocumentManagerCapability = ReturnType<
	typeof useDocumentManagerCapability
>["provides"];

export type UsePdfHighlightsOptions = {
	/** EmbedPDF capability; owned by `PdfViewerInner` (plugin context). */
	annotationCap: AnnotationCapabilityProvides;
	/** EmbedPDF capability; returns a fresh scope each render, so never a dep. */
	docCap: DocumentManagerCapability;
	docId: string;
	/** Sidecar location for `marks/annotations.json` (null for loose PDFs). */
	paperAbsPath: string | null;
	/** Paper-relative PDF path; sidecar annotations are filtered by it. */
	sourcePdfKey?: string;
	vaultPath: string | null;
	/** Stable paper key stamped onto the published highlight view models. */
	paperKey: string | null;
	/** Import waits for the document, which is what makes the page count > 0. */
	totalPages: number;
	/** Prop-latest ref so publishing never re-fires on parent re-render. */
	onHighlightsChangeRef: RefObject<PdfViewerProps["onHighlightsChange"]>;
};

export type PdfHighlights = {
	runAnnotationBatch: (action: () => void) => void;
	replayAnnotationHistory: (redo: boolean) => void;
	highlights: PdfHighlight[];
	/** Mirror for the imperative handle (must not re-register per change). */
	highlightsRef: RefObject<PdfHighlight[]>;
	/** Annotation id → normalized rect, for gutter-pin placement. */
	highlightAnchors: Map<string, NormalizedRect>;
	/** 0-based page index → in-text link annotations with a target. */
	citationLinks: Map<number, PdfLinkAnnoObject[]>;
	/** Re-read the plugin scope; also the annotation-event handler. */
	rebuildHighlights: () => void;
	/** Create one text-markup annotation per selected page span; returns the new ids. */
	createHighlights: (
		pages: FormattedSelection[],
		color: HighlightColor,
		quote: string,
		/**
		 * Translated selection, in page fractions. Stored beside the English
		 * glyph boxes and painted only while the translation overlay is on.
		 */
		translatedPages?: readonly VisibleSelectionPage[],
		/** Markup shape; defaults to a highlight. */
		shape?: PdfTextMarkupKind,
	) => { pageIndex: number; id: string }[];
	/** Write a 批注 comment onto an existing highlight (empty clears it). */
	updateHighlightComment: (
		pageIndex: number,
		id: string,
		comment: string,
	) => void;
	/** Change the color of an existing highlight annotation. */
	updateHighlightColor: (
		pageIndex: number,
		id: string,
		color: HighlightColor,
	) => void;
	deleteHighlightAnnotation: (pageIndex: number, id: string) => void;
	/**
	 * Whether an annotation belongs to the sidecar: created, imported or edited
	 * in this session. Native PDF markup is read-only here — the PDF file owns
	 * it, and Agentero does not write annotations back.
	 */
	isSidecarAnnotation: (id: string) => boolean;
};

export function usePdfHighlights({
	annotationCap,
	docCap,
	docId,
	paperAbsPath,
	sourcePdfKey = MAIN_PDF_KEY,
	vaultPath,
	paperKey,
	totalPages,
	onHighlightsChangeRef,
}: UsePdfHighlightsOptions): PdfHighlights {
	const { provides: historyCap } = useCapability<PdfHistoryPlugin>("history");
	const history = historyCap?.forDocument(docId);
	const historyReplayRef = useRef<ReturnType<
		typeof createAnnotationHistoryReplay
	> | null>(null);
	const runAnnotationBatch = useCallback(
		(action: () => void) => {
			if (history) history.batch(action);
			else action();
		},
		[history],
	);
	const replayAnnotationHistory = useCallback((redo: boolean) => {
		void historyReplayRef.current?.replay(redo);
	}, []);
	const [highlights, setHighlights] = useState<PdfHighlight[]>([]);
	/** Normalized annotation rects for pin placement, keyed by annotation id. */
	const [highlightAnchors, setHighlightAnchors] = useState(
		() => new Map<string, NormalizedRect>(),
	);
	const [citationLinks, setCitationLinks] = useState<
		Map<number, PdfLinkAnnoObject[]>
	>(new Map());
	const highlightsRef = useRef(highlights);
	highlightsRef.current = highlights;
	const importedRef = useRef(false);
	const importingRef = useRef(false);
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const deleteQueueRef = useRef<ReturnType<
		typeof createAnnotationDeleteQueue
	> | null>(null);
	const initialImportDoneRef = useRef(false);
	const knownAnnotationIdsRef = useRef(new Set<string>());
	const unsavedAnnotationChangesRef = useRef(
		new Map<string, AnnotationEvent>(),
	);
	const adoptionTombstonesRef = useRef(
		new Map<string, AnnotationTransferItem>(),
	);
	const nativeAdoptionKeysRef = useRef(new Set<string>());
	const pendingPeerEventsRef = useRef<
		Exclude<AnnotationEvent, { type: "loaded" }>[]
	>([]);
	const applyPeerEvent = useCallback(
		(event: Exclude<AnnotationEvent, { type: "loaded" }>) => {
			if (!initialImportDoneRef.current) {
				pendingPeerEventsRef.current.push(event);
				return;
			}
			const scope = annotationCap?.forDocument(docId);
			if (!scope) return;
			knownAnnotationIdsRef.current.add(event.annotation.id);
			unsavedAnnotationChangesRef.current.set(event.annotation.id, event);
			const wasImporting = importingRef.current;
			importingRef.current = true;
			try {
				history?.invalidate([event.annotation.id]);
				const apply = () => {
					if (event.type === "delete" && deleteQueueRef.current) {
						const tracked = scope.getAnnotationById(event.annotation.id);
						if (tracked && isLiveAnnotation(tracked))
							deleteQueueRef.current.delete(
								event.pageIndex,
								event.annotation.id,
							);
					} else applyAnnotationMutation(scope, event);
				};
				if (history) history.withoutRecording(apply);
				else apply();
				scope.commit();
			} catch (error) {
				notifyError(errorText(error));
			} finally {
				importingRef.current = wasImporting;
			}
		},
		[annotationCap, docId, history],
	);
	useEffect(() => {
		if (!paperAbsPath || !annotationCap) return;
		return subscribeAnnotationPeer(
			paperAbsPath,
			docId,
			applyPeerEvent,
			sourcePdfKey,
		);
	}, [paperAbsPath, docId, annotationCap, applyPeerEvent, sourcePdfKey]);

	const rebuildHighlights = useCallback(() => {
		if (!annotationCap) return;
		const scope = annotationCap.forDocument(docId);
		// Deleted annotations stay in the plugin's tracked list until an async
		// commit purges them (and a dropped commit can leave them there for the
		// session). They must not reach the rail, pins or paint layers.
		const all = scope.getAnnotations().filter(isLiveAnnotation);
		const doc = docCap?.getDocument(docId);
		const objects = all.map((a) => a.object).filter(isTextMarkupObject);
		const list = objects.map((o) => {
			const view = highlightViewFromObject(o, paperKey ?? "");
			if (!knownAnnotationIdsRef.current.has(o.id)) view.readOnly = true;
			const size = doc?.pages[o.pageIndex]?.size;
			if (size?.width && size?.height) {
				const pw = size.width;
				const ph = size.height;
				const sourceRects = o.segmentRects?.length ? o.segmentRects : [o.rect];
				view.rects = sourceRects.map((r) => ({
					x: r.origin.x / pw,
					y: r.origin.y / ph,
					w: r.size.width / pw,
					h: r.size.height / ph,
				}));
			}
			return view;
		});
		setHighlights(list);
		onHighlightsChangeRef.current?.(list);
		// Pin anchors: normalize each annotation rect here, where the objects are
		// already in hand, so pin geometry never reads plugin state during render.
		const anchors = new Map<string, NormalizedRect>();
		for (const o of objects) {
			const size = doc?.pages[o.pageIndex]?.size;
			if (!size?.width || !size?.height) continue;
			anchors.set(o.id, {
				x: o.rect.origin.x / size.width,
				y: o.rect.origin.y / size.height,
				w: o.rect.size.width / size.width,
				h: o.rect.size.height / size.height,
			});
		}
		setHighlightAnchors(anchors);
		const links = new Map<number, PdfLinkAnnoObject[]>();
		for (const tracked of all) {
			const o = tracked.object;
			if (isLinkObject(o) && o.target) {
				const arr = links.get(o.pageIndex);
				if (arr) arr.push(o);
				else links.set(o.pageIndex, [o]);
			}
		}
		// The link set only changes when a link annotation is added / removed /
		// retargeted — saving a comment or recoloring a highlight leaves it
		// identical. Keep the previous map reference then, so the pages' link
		// layers don't re-render (elements are the plugin's tracked annotation
		// objects, so identity per element is the equality that matters).
		setCitationLinks((prev) => {
			if (prev.size === links.size) {
				let unchanged = true;
				for (const [page, next] of links) {
					const old = prev.get(page);
					if (
						!old ||
						old.length !== next.length ||
						next.some((link, i) => link !== old[i])
					) {
						unchanged = false;
						break;
					}
				}
				if (unchanged) return prev;
			}
			return links;
		});
	}, [annotationCap, docCap, docId, paperKey, onHighlightsChangeRef]);

	// A batch import emits one event per annotation within a single task;
	// coalesce the burst into one rebuild (n events → O(n²) full walks → O(n)).
	const rebuildPendingRef = useRef(false);
	const scheduleRebuild = useCallback(() => {
		if (rebuildPendingRef.current) return;
		rebuildPendingRef.current = true;
		queueMicrotask(() => {
			rebuildPendingRef.current = false;
			rebuildHighlights();
		});
	}, [rebuildHighlights]);

	const persistAnnotations = useCallback(() => {
		if (!paperAbsPath || !annotationCap) return;
		const knownIds = new Set(knownAnnotationIdsRef.current);
		const changes = new Map(unsavedAnnotationChangesRef.current);
		// Capture while this document still exists, including an unmount flush.
		const exported = annotationCap
			.forDocument(docId)
			.exportAnnotations()
			.toPromise();
		void enqueueAnnotationSave(paperAbsPath, async () => {
			// Sidecar entries are the editable copies. PDF annotations are adopted
			// separately and matched by position, because their id changes every
			// open. The PDF file is not written.
			const snapshot = (await exported).filter(
				(item) =>
					knownIds.has(item.annotation.id) || changes.has(item.annotation.id),
			);
			const items = stampAnnotationSourcePdfKey(snapshot, sourcePdfKey);
			const editedIds = new Set(
				[...changes.keys()].filter((id) =>
					unsavedAnnotationChangesRef.current.has(id),
				),
			);
			const tombstones = [...adoptionTombstonesRef.current.entries()];
			await mergeAnnotationItems(
				paperAbsPath,
				(disk) => ({
					items: mergeAdoptionTombstones(
						mergeAnnotationSnapshot(items, disk, knownIds, editedIds),
						tombstones.map(([, item]) => item),
					),
					result: undefined,
				}),
				vaultPath,
			);
			for (const [key] of tombstones) adoptionTombstonesRef.current.delete(key);
			for (const [id, event] of changes) {
				if (unsavedAnnotationChangesRef.current.get(id) === event) {
					unsavedAnnotationChangesRef.current.delete(id);
				}
			}
		}).catch((error) => notifyError(errorText(error)));
	}, [paperAbsPath, annotationCap, docId, vaultPath, sourcePdfKey]);

	/** Deletions bypass the normal debounce. */
	const scheduleSave = useCallback(
		(immediate = false) => {
			if (!paperAbsPath || !annotationCap) return;
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
			saveTimerRef.current = setTimeout(
				() => {
					saveTimerRef.current = null;
					persistAnnotations();
				},
				immediate ? 0 : HIGHLIGHT_SAVE_DEBOUNCE_MS,
			);
		},
		[paperAbsPath, annotationCap, persistAnnotations],
	);
	useLayoutEffect(
		() => () => {
			if (!saveTimerRef.current) return;
			clearTimeout(saveTimerRef.current);
			saveTimerRef.current = null;
			persistAnnotations();
		},
		[persistAnnotations],
	);

	useEffect(() => {
		if (!annotationCap) return;
		const queue = createAnnotationDeleteQueue(
			annotationCap.forDocument(docId),
			(error) =>
				notifyError(i18n.t("viewer:pdf.annotationDeleteFailed"), {
					description: error === undefined ? undefined : errorText(error),
				}),
			history
				? (action) => {
						history.withoutRecording(action);
						annotationCap.forDocument(docId).commit();
					}
				: undefined,
		);
		deleteQueueRef.current = queue;
		return () => {
			queue.dispose();
			if (deleteQueueRef.current === queue) deleteQueueRef.current = null;
		};
	}, [annotationCap, docId, history]);

	useEffect(() => {
		if (!annotationCap) return;
		const scope = annotationCap.forDocument(docId);
		const off = scope.onAnnotationEvent((event) => {
			scheduleRebuild();
			if (
				event.type !== "loaded" &&
				!event.committed &&
				!importingRef.current
			) {
				// A native annotation's id changes every open. Recording the move,
				// the note or the deletion writes a sidecar copy that the next open
				// imports again. Text-markup note and colour changes are the
				// exception: they match the PDF annotation by geometry.
				if (
					!shouldRecordAnnotationEvent(
						event.annotation,
						knownAnnotationIdsRef.current.has(event.annotation.id),
						event.type,
						"patch" in event ? event.patch : undefined,
					)
				)
					return;
				if (event.type === "delete") {
					const tombstone = adoptionTombstone(
						event.annotation,
						sourcePdfKey,
						nativeAdoptionKeysRef.current,
					);
					const key = (
						tombstone?.annotation.custom as { adoptionKey?: string } | undefined
					)?.adoptionKey;
					if (tombstone && key)
						adoptionTombstonesRef.current.set(key, tombstone);
				} else if (event.type === "create") {
					const custom = event.annotation.custom as HighlightCustom | undefined;
					const key =
						custom?.adoptionKey ??
						nativeAdoptionKey(event.annotation, sourcePdfKey);
					if (key) adoptionTombstonesRef.current.delete(key);
				}
				knownAnnotationIdsRef.current.add(event.annotation.id);
				unsavedAnnotationChangesRef.current.set(event.annotation.id, event);
				if (paperAbsPath)
					publishAnnotationMutation(paperAbsPath, event, sourcePdfKey);
				scheduleSave(event.type === "delete");
			}
		});
		rebuildHighlights();
		return () => off();
	}, [
		annotationCap,
		docId,
		paperAbsPath,
		sourcePdfKey,
		rebuildHighlights,
		scheduleRebuild,
		scheduleSave,
	]);

	useEffect(() => {
		if (!annotationCap || !docCap || totalPages <= 0) return;
		const scope = annotationCap.forDocument(docId);
		// PDFium reads annotations after the document reports its page count.
		// Adopting at that earlier moment sees an empty page and never retries,
		// so the PDF's own marks stay read-only.
		let cancelListen = () => {};
		const stopListening = () => {
			const stop = cancelListen;
			cancelListen = () => {};
			stop();
		};
		const adoptLoadedAnnotations = () => {
			if (importedRef.current) return;
			importedRef.current = true;
			stopListening();
			void (async () => {
				let items: AnnotationTransferItem[] = paperAbsPath
					? await loadAnnotationItems(paperAbsPath, vaultPath)
					: [];
				if (paperAbsPath) {
					const doc = docCap.getDocument(docId);
					const migrated = await migrateHighlightMarks(
						paperAbsPath,
						(pageIndex) => doc?.pages[pageIndex]?.size ?? null,
					);
					if (migrated.length) {
						await enqueueAnnotationSave(paperAbsPath, async () => {
							items = await mergeAnnotationItems(
								paperAbsPath,
								(disk) => {
									const items = dedupeAnnotationItems([...disk, ...migrated]);
									return { items, result: items };
								},
								vaultPath,
							);
							await Promise.all(
								migrated.map((item) =>
									deleteMarkFile(paperAbsPath, item.annotation.id),
								),
							);
						}).catch((error) => notifyError(errorText(error)));
					}
				}
				// Copy PDF annotations into the sidecar once, matched by position so
				// the next open reuses the entry instead of creating another one.
				const live = scope
					.getAnnotations()
					.filter(isLiveAnnotation)
					.map((item) => item.object);
				nativeAdoptionKeysRef.current.clear();
				for (const annotation of live) {
					const key = nativeAdoptionKey(annotation, sourcePdfKey);
					if (key) nativeAdoptionKeysRef.current.add(key);
				}
				const adopted = applyNativeAdoption(items, live, sourcePdfKey);
				if (paperAbsPath && adopted.changed) {
					importingRef.current = true;
					await enqueueAnnotationSave(paperAbsPath, async () => {
						await mergeAnnotationItems(
							paperAbsPath,
							(disk) => {
								const next = applyNativeAdoption(disk, live, sourcePdfKey);
								return { items: next.items, result: next.items };
							},
							vaultPath,
						);
					}).catch((error) => notifyError(errorText(error)));
				}
				items = filterAnnotationItemsForPdf(adopted.items, sourcePdfKey);
				importingRef.current = true;
				if (adopted.hidden.length) {
					const hide = () => {
						for (const hidden of adopted.hidden) {
							if (deleteQueueRef.current) {
								deleteQueueRef.current.delete(hidden.pageIndex, hidden.id);
							} else {
								scope.deleteAnnotation(hidden.pageIndex, hidden.id);
							}
						}
					};
					if (history) history.withoutRecording(hide);
					else hide();
					scope.commit();
				}
				for (const item of items) {
					const deleted = (
						item.annotation.custom as { deleted?: boolean } | undefined
					)?.deleted;
					if (!deleted) knownAnnotationIdsRef.current.add(item.annotation.id);
				}
				const existing = scope
					.getAnnotations()
					.filter(isLiveAnnotation)
					.map((item) => item.object);
				const plan = planAnnotationItemImport(items, existing, sourcePdfKey);
				if (plan.imports.length) {
					const applyImports = () => scope.importAnnotations(plan.imports);
					if (history) history.withoutRecording(applyImports);
					else applyImports();
				}
				if (plan.annotationOverrides.length) {
					const apply = () => scope.updateAnnotations(plan.annotationOverrides);
					if (history) history.withoutRecording(apply);
					else apply();
					scope.commit();
				}
				setTimeout(() => {
					importingRef.current = false;
					initialImportDoneRef.current = true;
					for (const event of pendingPeerEventsRef.current.splice(0))
						applyPeerEvent(event);
					rebuildHighlights();
				}, 0);
			})();
		};
		// The engine's read does not wait for this effect. A document it found
		// nothing in looks like one still being read, so ask the plugin.
		if (annotationCap.hasLoadedAnnotations(docId)) {
			adoptLoadedAnnotations();
			return;
		}
		cancelListen = scope.onAnnotationEvent((event) => {
			if (event.type === "loaded") adoptLoadedAnnotations();
		});
		return () => {
			stopListening();
		};
	}, [
		annotationCap,
		docCap,
		docId,
		totalPages,
		paperAbsPath,
		sourcePdfKey,
		vaultPath,
		rebuildHighlights,
		applyPeerEvent,
		history,
	]);

	// The CLI/Agent appends highlights straight into `marks/annotations.json`
	// (`agentero mark add --kind highlight`). The import above runs once per
	// mount, so without this an open viewer would neither show those highlights
	// nor keep them: its next debounced export would overwrite the file.
	useEffect(() => {
		if (!paperAbsPath || !annotationCap || totalPages <= 0) return;
		const target = normalizePathKey(
			joinVaultPath(marksDir(paperAbsPath), ANNOTATIONS_FILE),
		);
		let cancelled = false;
		let burstTimer: number | null = null;

		const schedule = () => {
			if (burstTimer !== null) return;
			burstTimer = window.setTimeout(() => {
				burstTimer = null;
				void reimport();
			}, ANNOTATIONS_REIMPORT_BURST_MS);
		};

		const applyItems = (items: AnnotationTransferItem[]) => {
			const scoped = filterAnnotationItemsForPdf(items, sourcePdfKey);
			const scope = annotationCap.forDocument(docId);
			const tracked = scope.getAnnotations();
			const existing = tracked
				.filter(isLiveAnnotation)
				.map((item) => item.object);
			const plan = planAnnotationItemImport(scoped, existing, sourcePdfKey);
			plan.imports = plan.imports.filter(
				(item) => !knownAnnotationIdsRef.current.has(item.annotation.id),
			);
			plan.annotationOverrides = plan.annotationOverrides.filter(
				(item) => !unsavedAnnotationChangesRef.current.has(item.id),
			);
			if (!plan.imports.length && !plan.annotationOverrides.length) return;
			importingRef.current = true;
			history?.invalidate([
				...plan.imports.map((item) => item.annotation.id),
				...plan.annotationOverrides.map((item) => item.id),
			]);
			if (plan.imports.length) {
				for (const item of plan.imports)
					knownAnnotationIdsRef.current.add(item.annotation.id);
				scope.importAnnotations(plan.imports);
			}
			if (plan.annotationOverrides.length) {
				const apply = () => scope.updateAnnotations(plan.annotationOverrides);
				if (history) history.withoutRecording(apply);
				else apply();
				scope.commit();
			}
			setTimeout(() => {
				importingRef.current = false;
				rebuildHighlights();
			}, 0);
		};

		const reimport = async () => {
			// The mount-time import is still filling the scope; comparing against
			// it now would re-import the same ids. Wait one burst and retry.
			if (importingRef.current || !initialImportDoneRef.current) {
				schedule();
				return;
			}
			const items = await loadAnnotationItems(paperAbsPath, vaultPath);
			if (cancelled) return;
			applyItems(items);
		};

		const unsub = listenVaultFileChangedGated((payload) => {
			const paths = [...payload.paths];
			if (payload.rename) {
				paths.push(payload.rename.from, payload.rename.to);
			}
			if (!paths.some((path) => normalizePathKey(path) === target)) return;
			schedule();
		});
		return () => {
			cancelled = true;
			if (burstTimer !== null) window.clearTimeout(burstTimer);
			unsub();
		};
	}, [
		annotationCap,
		docId,
		paperAbsPath,
		sourcePdfKey,
		totalPages,
		vaultPath,
		rebuildHighlights,
		history,
	]);

	const createHighlights = useCallback(
		(
			pages: FormattedSelection[],
			color: HighlightColor,
			quote: string,
			translatedPages?: readonly VisibleSelectionPage[],
			shape: PdfTextMarkupKind = "highlight",
		) => {
			const scope = annotationCap?.forDocument(docId);
			if (!scope) return [] as { pageIndex: number; id: string }[];
			const underline = shape === "underline";
			const hex = normalizeHighlightColor(color);
			const created: { pageIndex: number; id: string }[] = [];
			runAnnotationBatch(() => {
				for (const page of pages) {
					const id = crypto.randomUUID();
					const visible = translatedPages?.find(
						(item) => item.pageIndex === page.pageIndex,
					);
					const custom: HighlightCustom = {
						app: "agentero",
						paletteKey: hex,
						quote,
						sourcePdfKey,
					};
					const anchors = (
						page as FormattedSelection & Pick<HighlightCustom, "readerAnchors">
					).readerAnchors;
					if (anchors?.length) custom.readerAnchors = anchors;
					if (visible?.rects.length) {
						custom.translatedRects = visible.rects;
						if (!underline) custom.sourceHint = visible.sourceHint === true;
					}
					const base = {
						id,
						pageIndex: page.pageIndex,
						rect: page.rect,
						segmentRects: page.segmentRects,
						strokeColor: hex,
						// Underlines read as a solid stroke; highlights keep the
						// translucent fill used by the palette.
						opacity: underline
							? 1
							: custom.sourceHint
								? SENTENCE_HINT_OPACITY
								: highlightOpacityForColor(hex),
						created: new Date(),
						custom,
					};
					const obj: PdfHighlightAnnoObject | PdfUnderlineAnnoObject = underline
						? { ...base, type: PdfAnnotationSubtype.UNDERLINE }
						: { ...base, type: PdfAnnotationSubtype.HIGHLIGHT };
					scope.createAnnotation(page.pageIndex, obj);
					created.push({ pageIndex: page.pageIndex, id });
				}
			});
			return created;
		},
		[annotationCap, docId, runAnnotationBatch, sourcePdfKey],
	);

	const updateHighlightComment = useCallback(
		(pageIndex: number, id: string, comment: string) => {
			const scope = annotationCap?.forDocument(docId);
			if (!scope) return;
			const tracked = scope.getAnnotationById(id);
			if (!tracked || !isLiveAnnotation(tracked)) return;
			if (!knownAnnotationIdsRef.current.has(id)) return;
			if ((tracked.object.contents?.trim() ?? "") === comment.trim()) return;
			scope.updateAnnotation(pageIndex, id, {
				contents: comment.trim() || undefined,
			});
		},
		[annotationCap, docId],
	);

	const updateHighlightColor = useCallback(
		(pageIndex: number, id: string, color: HighlightColor) => {
			const scope = annotationCap?.forDocument(docId);
			if (!scope) return;
			const tracked = scope.getAnnotationById(id);
			if (
				!tracked ||
				!isLiveAnnotation(tracked) ||
				!isTextMarkupObject(tracked.object)
			) {
				return;
			}
			if (!knownAnnotationIdsRef.current.has(id)) return;
			const obj = tracked.object;
			const custom = (obj.custom ?? {}) as HighlightCustom;
			const hex = normalizeHighlightColor(color);
			if (custom.paletteKey === hex && obj.strokeColor === hex) return;
			scope.updateAnnotation(pageIndex, id, {
				strokeColor: hex,
				custom: { ...custom, paletteKey: hex },
			});
		},
		[annotationCap, docId],
	);

	useEffect(() => {
		if (!annotationCap || !history) return;
		const replay = createAnnotationHistoryReplay(
			annotationCap.forDocument(docId),
			history,
			(error) => notifyError(errorText(error)),
		);
		historyReplayRef.current = replay;
		return () => {
			replay.dispose();
			if (historyReplayRef.current === replay) historyReplayRef.current = null;
		};
	}, [annotationCap, docId, history]);

	const deleteHighlightAnnotation = useCallback(
		(pageIndex: number, id: string) => {
			deleteQueueRef.current?.delete(pageIndex, id);
		},
		[],
	);
	const isSidecarAnnotation = useCallback(
		(id: string) => knownAnnotationIdsRef.current.has(id),
		[],
	);

	return {
		runAnnotationBatch,
		replayAnnotationHistory,
		highlights,
		highlightsRef,
		highlightAnchors,
		citationLinks,
		rebuildHighlights,
		createHighlights,
		updateHighlightComment,
		updateHighlightColor,
		deleteHighlightAnnotation,
		isSidecarAnnotation,
	};
}
