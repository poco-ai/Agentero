import {
	type PdfAnnotationObject,
	PdfAnnotationSubtype,
} from "@embedpdf/models";
import type { AnnotationTransferItem } from "@embedpdf/plugin-annotation";
import type {
	HighlightCustom,
	PdfTextMarkupAnnoObject,
} from "@/lib/pdf/highlight/types";
import { MAIN_PDF_KEY } from "@/lib/pdf/source-pdf";

const MARKUP_OVERRIDE_FIELDS = [
	"contents",
	"strokeColor",
	"color",
	"opacity",
	"custom",
] as const satisfies readonly (keyof PdfTextMarkupAnnoObject)[];

export type MarkupAnnotationOverride = {
	pageIndex: number;
	id: string;
	patch: Partial<PdfTextMarkupAnnoObject>;
};

export type AnnotationImportPlan = {
	imports: AnnotationTransferItem[];
	annotationOverrides: MarkupAnnotationOverride[];
};

/** Both shapes share the overrideable text-markup fields. */
function isTextMarkupType(type: PdfAnnotationSubtype): boolean {
	return (
		type === PdfAnnotationSubtype.HIGHLIGHT ||
		type === PdfAnnotationSubtype.UNDERLINE
	);
}

type SerializedAnnotation = Omit<
	AnnotationTransferItem["annotation"],
	"created" | "modified"
> & {
	created?: Date | string | null;
	modified?: Date | string | null;
};

/**
 * PDF a text-markup annotation belongs to. `annotations.json` is paper-level,
 * so without this field a supplementary PDF would import the main PDF's
 * highlights. Legacy entries (and tools that do not know the source) belong to
 * the main PDF.
 */
export function annotationSourcePdfKey(item: AnnotationTransferItem): string {
	const custom = item.annotation?.custom as HighlightCustom | undefined;
	return typeof custom?.sourcePdfKey === "string" && custom.sourcePdfKey
		? custom.sourcePdfKey
		: MAIN_PDF_KEY;
}

/**
 * Whether an update patch changes annotation content rather than only its
 * geometry. Move, resize and rotate gestures only touch geometry; a note,
 * colour, reply or metadata change means the annotation was really edited.
 * `author` is excluded on purpose: the plugin stamps it onto every update.
 */
const CONTENT_PATCH_FIELDS = [
	"contents",
	"strokeColor",
	"color",
	"fontColor",
	"backgroundColor",
	"opacity",
	"custom",
	"subject",
	"created",
	"modified",
	"inReplyToId",
	"replyType",
	"flags",
	"richText",
] as const;

export function patchesAnnotationContent(patch: unknown): boolean {
	if (!patch || typeof patch !== "object") return false;
	return CONTENT_PATCH_FIELDS.some((field) => field in patch);
}

/**
 * Keep annotations made on the opened PDF. Links stay paper-level. Adopted
 * markup (highlights, notes, free text) carries `sourcePdfKey`; legacy entries
 * without it belong to the main PDF.
 */
export function filterAnnotationItemsForPdf(
	items: readonly AnnotationTransferItem[],
	sourcePdfKey: string,
): AnnotationTransferItem[] {
	return items.filter((item) => {
		const type = item.annotation?.type;
		if (type === undefined) return false;
		if (!isAdoptableNative(type)) return true;
		return annotationSourcePdfKey(item) === sourcePdfKey;
	});
}

/**
 * Stamp the opened PDF onto exported text-markup annotations that have no
 * source yet (native PDF annotations, legacy sidecar entries being edited).
 * The sidecar stays paper-level; the next viewer only imports its own subset.
 */
export function stampAnnotationSourcePdfKey(
	items: readonly AnnotationTransferItem[],
	sourcePdfKey: string,
): AnnotationTransferItem[] {
	return items.map((item) => {
		if (!isAdoptableNative(item.annotation.type)) return item;
		const custom = (item.annotation.custom ?? {}) as HighlightCustom;
		if (typeof custom.sourcePdfKey === "string" && custom.sourcePdfKey) {
			return item;
		}
		return {
			...item,
			annotation: {
				...item.annotation,
				custom: { ...custom, sourcePdfKey },
			},
		} as AnnotationTransferItem;
	});
}

function reviveDate(value: unknown): Date | undefined {
	if (value instanceof Date)
		return Number.isNaN(value.getTime()) ? undefined : value;
	if (typeof value !== "string" || !value.trim()) return undefined;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * `annotations.json` is JSON, so a saved annotation's `created` / `modified`
 * Date becomes an ISO string. PDFium calls Date methods directly when creating
 * the annotation, which rejects the whole import. Restore the two fields at the
 * file boundary so reopened highlights commit like freshly created ones.
 */
export function reviveAnnotationDates(
	item: AnnotationTransferItem,
): AnnotationTransferItem {
	const annotation = item.annotation as SerializedAnnotation;
	const created = reviveDate(annotation.created);
	const modified = reviveDate(annotation.modified);
	if (created === annotation.created && modified === annotation.modified)
		return item;
	return {
		...item,
		annotation: {
			...annotation,
			created,
			modified,
		} as AnnotationTransferItem["annotation"],
	};
}

function stableValueKey(value: unknown): string {
	return (
		JSON.stringify(value, (_key, nested) => {
			if (!nested || typeof nested !== "object" || Array.isArray(nested))
				return nested;
			return Object.fromEntries(
				Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			);
		}) ?? "undefined"
	);
}

/** Native links without /NM get a fresh id on every PDFium open. */
function linkContentKey(item: AnnotationTransferItem): string | null {
	if (item.annotation?.type !== PdfAnnotationSubtype.LINK || item.ctx != null)
		return null;
	const { id: _id, ...annotation } = item.annotation;
	// Ignore only the link's transient id. Keep target ids, styles and metadata.
	// Entries with transfer context are always preserved.
	return stableValueKey({ ...item, annotation });
}

/** Compact exact link copies as well as repeated ids, without mutating input. */
export function dedupeAnnotationItems(
	items: readonly AnnotationTransferItem[],
	existing: readonly PdfAnnotationObject[] = [],
): AnnotationTransferItem[] {
	const ids = new Set(existing.map((annotation) => annotation.id));
	const links = new Set(
		existing
			.map((annotation) => linkContentKey({ annotation }))
			.filter((key): key is string => key !== null),
	);
	const result: AnnotationTransferItem[] = [];
	for (const item of items) {
		const id = item.annotation?.id;
		if (id && ids.has(id)) continue;
		const key = linkContentKey(item);
		if (key !== null && links.has(key)) continue;
		if (id) ids.add(id);
		if (key !== null) links.add(key);
		result.push(item);
	}
	return result;
}

/**
 * PDF annotations we can edit in the sidecar. Links and form widgets stay
 * where they are: links are navigation, and widgets fail to be created.
 */
const UNADOPTABLE_NATIVE_TYPES = new Set<PdfAnnotationSubtype>([
	PdfAnnotationSubtype.UNKNOWN,
	PdfAnnotationSubtype.LINK,
	PdfAnnotationSubtype.POPUP,
	PdfAnnotationSubtype.FILEATTACHMENT,
	PdfAnnotationSubtype.SOUND,
	PdfAnnotationSubtype.MOVIE,
	PdfAnnotationSubtype.WIDGET,
	PdfAnnotationSubtype.SCREEN,
	PdfAnnotationSubtype.PRINTERMARK,
	PdfAnnotationSubtype.TRAPNET,
	PdfAnnotationSubtype.WATERMARK,
	PdfAnnotationSubtype.THREED,
	PdfAnnotationSubtype.RICHMEDIA,
	PdfAnnotationSubtype.XFAWIDGET,
]);

function isAdoptableNative(type: PdfAnnotationSubtype): boolean {
	return !UNADOPTABLE_NATIVE_TYPES.has(type);
}

function customOf(annotation: PdfAnnotationObject): HighlightCustom {
	return (annotation.custom ?? {}) as HighlightCustom;
}

function isAdoptedAnnotation(annotation: PdfAnnotationObject): boolean {
	const custom = customOf(annotation);
	return custom.origin === "pdf" || Boolean(custom.adoptionKey);
}

function isAdoptionTombstone(annotation: PdfAnnotationObject): boolean {
	return customOf(annotation).deleted === true;
}

/** Whether an entry was created by Agentero or one of its importers. */
function hasAppMarker(annotation: PdfAnnotationObject): boolean {
	return customOf(annotation).app === "agentero";
}

/**
 * Unmarked widgets and the other non-editable PDF objects. They must not be
 * imported: creating a widget fails and leaves a phantom annotation.
 */
function isDiscardedNativeCopy(annotation: PdfAnnotationObject): boolean {
	if (hasAppMarker(annotation)) return false;
	if (annotation.type === PdfAnnotationSubtype.LINK) return false;
	return !isAdoptableNative(annotation.type);
}

/**
 * Position identity of a PDF annotation. PDFium gives annotations without
 * `/NM` a fresh id on every open, so the sidecar copy is matched by where it
 * sits. Contents and colour stay out of the key: those are the edits.
 */
export function nativeAdoptionKey(
	annotation: PdfAnnotationObject,
	sourcePdfKey: string,
): string | null {
	if (!isAdoptableNative(annotation.type)) return null;
	const markup = isTextMarkupType(annotation.type)
		? ((annotation as PdfTextMarkupAnnoObject).segmentRects ?? [])
		: [];
	return stableValueKey({
		pageIndex: annotation.pageIndex,
		type: annotation.type,
		rect: annotation.rect,
		segmentRects: markup,
		intent: annotation.intent ?? "",
		sourcePdfKey,
	});
}

/** Key stored on an adopted entry, or its geometry when it has not been stamped yet. */
function sidecarMatchKey(annotation: PdfAnnotationObject): string | null {
	if (hasAppMarker(annotation) && !isAdoptedAnnotation(annotation)) return null;
	if (!isAdoptableNative(annotation.type)) return null;
	return (
		customOf(annotation).adoptionKey ??
		nativeAdoptionKey(
			annotation,
			annotationSourcePdfKey({ annotation } as AnnotationTransferItem),
		)
	);
}

function withAdoptionCustom(
	annotation: PdfAnnotationObject,
	sourcePdfKey: string,
	key: string,
	deleted = false,
): PdfAnnotationObject {
	const custom: HighlightCustom = {
		...customOf(annotation),
		app: "agentero",
		origin: "pdf",
		sourcePdfKey,
		adoptionKey: key,
	};
	if (deleted) custom.deleted = true;
	else delete custom.deleted;
	return { ...annotation, custom };
}

/**
 * Fold sidecar copies of one PDF annotation back into one entry per position.
 * Older builds exported every tracked annotation on close, and each open
 * assigned a fresh id. Agentero-created annotations carry `custom.app` and
 * are left alone. A later copy's note and colour win.
 */
export function compactNativeAnnotationCopies(
	items: readonly AnnotationTransferItem[],
): AnnotationTransferItem[] {
	const kept = new Map<string, AnnotationTransferItem>();
	const result: AnnotationTransferItem[] = [];
	for (const item of items) {
		const annotation = item.annotation;
		if (annotation && isDiscardedNativeCopy(annotation)) continue;
		const key = annotation ? sidecarMatchKey(annotation) : null;
		if (!annotation || !key) {
			result.push(item);
			continue;
		}
		const first = kept.get(key);
		if (!first) {
			kept.set(key, item);
			result.push(item);
			continue;
		}
		const winner = isAdoptionTombstone(first.annotation)
			? first
			: isAdoptionTombstone(annotation)
				? item
				: mergeNativeCopy(first, item);
		if (winner !== first) {
			kept.set(key, winner);
			result[result.indexOf(first)] = winner;
		}
	}
	return result;
}

/** Carry a later copy's note / colour / app metadata onto the kept entry. */
function mergeNativeCopy(
	kept: AnnotationTransferItem,
	duplicate: AnnotationTransferItem,
): AnnotationTransferItem {
	const target = kept.annotation;
	const source = duplicate.annotation;
	const patch: Record<string, unknown> = {};
	if (source.custom)
		patch.custom = compactCustom({
			...customOf(target),
			...customOf(source),
		});
	if (source.contents?.trim()) patch.contents = source.contents;
	if ("strokeColor" in source && source.strokeColor)
		patch.strokeColor = source.strokeColor;
	if ("color" in source && source.color) patch.color = source.color;
	if ("opacity" in source && source.opacity !== undefined)
		patch.opacity = source.opacity;
	if ("fontColor" in source && source.fontColor)
		patch.fontColor = source.fontColor;
	return Object.keys(patch).length
		? { ...kept, annotation: { ...target, ...patch } }
		: kept;
}

/** Drop empty values so a sparse later copy does not blank an earlier one. */
function compactCustom(
	custom: HighlightCustom | undefined,
): HighlightCustom | undefined {
	if (!custom) return undefined;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(custom)) {
		if (value === undefined || value === null || value === "") continue;
		out[key] = value;
	}
	return Object.keys(out).length ? (out as HighlightCustom) : undefined;
}

function markupOverridePatch(
	existing: PdfTextMarkupAnnoObject,
	saved: PdfTextMarkupAnnoObject,
): Partial<PdfTextMarkupAnnoObject> | null {
	const patch: Record<string, unknown> = {};
	for (const key of MARKUP_OVERRIDE_FIELDS) {
		if (stableValueKey(existing[key]) === stableValueKey(saved[key])) continue;
		patch[key] = saved[key];
	}
	return Object.keys(patch).length
		? (patch as Partial<PdfTextMarkupAnnoObject>)
		: null;
}

const ADOPTION_OVERRIDE_FIELDS = [
	"contents",
	"strokeColor",
	"color",
	"opacity",
	"fontColor",
	"custom",
] as const;

function adoptionOverridePatch(
	existing: PdfAnnotationObject,
	saved: PdfAnnotationObject,
): Partial<PdfAnnotationObject> | null {
	if (isTextMarkupType(existing.type) && existing.type === saved.type) {
		return markupOverridePatch(
			existing as PdfTextMarkupAnnoObject,
			saved as PdfTextMarkupAnnoObject,
		);
	}
	const patch: Record<string, unknown> = {};
	for (const key of ADOPTION_OVERRIDE_FIELDS) {
		if (!(key in saved)) continue;
		const savedValue = saved[key as keyof PdfAnnotationObject];
		const existingValue = existing[key as keyof PdfAnnotationObject];
		if (stableValueKey(existingValue) === stableValueKey(savedValue)) continue;
		patch[key] = savedValue;
	}
	return Object.keys(patch).length
		? (patch as Partial<PdfAnnotationObject>)
		: null;
}

export type NativeAdoptionPlan = {
	items: AnnotationTransferItem[];
	/** PDF annotations whose sidecar copy was deleted. Hide them in memory. */
	hidden: { pageIndex: number; id: string }[];
	changed: boolean;
};

/**
 * Copy PDF annotations into the sidecar so they can be edited without writing
 * the PDF. A later open matches them by position, rewrites the fresh PDFium id
 * onto the same entry, and does not create a second annotation. A deleted
 * entry stays as a tombstone so the PDF copy does not come back.
 */
export function applyNativeAdoption(
	disk: readonly AnnotationTransferItem[],
	live: readonly PdfAnnotationObject[],
	sourcePdfKey: string,
): NativeAdoptionPlan {
	const next: AnnotationTransferItem[] = [];
	const byKey = new Map<string, number>();
	const byId = new Map<string, number>();
	let changed = false;
	for (const item of disk) {
		const annotation = item.annotation;
		if (!annotation) {
			next.push(item);
			continue;
		}
		if (isDiscardedNativeCopy(annotation)) {
			changed = true;
			continue;
		}
		const belongs =
			isAdoptableNative(annotation.type) &&
			annotationSourcePdfKey(item) === sourcePdfKey;
		const key = belongs ? sidecarMatchKey(annotation) : null;
		if (!key) {
			if (belongs && annotation.id && !byId.has(annotation.id)) {
				byId.set(annotation.id, next.length);
			}
			next.push(item);
			continue;
		}
		const previous = byKey.get(key);
		if (previous === undefined) {
			byKey.set(key, next.length);
			if (annotation.id && !byId.has(annotation.id)) {
				byId.set(annotation.id, next.length);
			}
			next.push(item);
			continue;
		}
		changed = true;
		const kept = next[previous];
		if (!kept || isAdoptionTombstone(kept.annotation)) continue;
		if (isAdoptionTombstone(annotation)) {
			next[previous] = item;
			continue;
		}
		next[previous] = mergeNativeCopy(kept, item);
	}

	const hidden: { pageIndex: number; id: string }[] = [];
	for (const annotation of live) {
		if (!isAdoptableNative(annotation.type)) continue;
		if (hasAppMarker(annotation) && !isAdoptedAnnotation(annotation)) continue;
		const key = nativeAdoptionKey(annotation, sourcePdfKey);
		if (!key) continue;
		const index = byKey.get(key) ?? byId.get(annotation.id);
		if (index === undefined) {
			changed = true;
			byKey.set(key, next.length);
			next.push({
				annotation: withAdoptionCustom(annotation, sourcePdfKey, key),
			});
			continue;
		}
		const current = next[index];
		if (!current) continue;
		byKey.set(key, index);
		if (isAdoptionTombstone(current.annotation)) {
			hidden.push({ pageIndex: annotation.pageIndex, id: annotation.id });
			continue;
		}
		let updated = current;
		if (updated.annotation.id !== annotation.id) {
			updated = {
				...updated,
				annotation: { ...updated.annotation, id: annotation.id },
			};
			changed = true;
		}
		if (!isAdoptedAnnotation(updated.annotation)) {
			updated = {
				...updated,
				annotation: withAdoptionCustom(updated.annotation, sourcePdfKey, key),
			};
			changed = true;
		}
		next[index] = updated;
	}
	return { items: next, hidden, changed };
}

/**
 * Sidecar entry that keeps a deleted PDF annotation from being adopted again.
 * Synthesizes a geometric fallback key for unadopted native marks and for
 * migrated/legacy marks (`custom.app === "agentero"` lacking `origin: "pdf"` /
 * `adoptionKey`) whose geometry matches a native PDF annotation in the open
 * document.
 */
export function adoptionTombstone(
	annotation: PdfAnnotationObject,
	sourcePdfKey: string,
	nativeKeys?: ReadonlySet<string>,
): AnnotationTransferItem | null {
	if (!isAdoptableNative(annotation.type)) return null;
	const custom = customOf(annotation);
	const geometricKey = nativeAdoptionKey(annotation, sourcePdfKey);
	const isNativeBacked =
		custom.origin === "pdf" ||
		Boolean(custom.adoptionKey) ||
		!hasAppMarker(annotation) ||
		(geometricKey !== null && Boolean(nativeKeys?.has(geometricKey)));
	if (!isNativeBacked) return null;
	const key = custom.adoptionKey ?? geometricKey;
	if (!key) return null;
	return {
		annotation: withAdoptionCustom(annotation, sourcePdfKey, key, true),
	};
}

export function mergeAdoptionTombstones(
	items: readonly AnnotationTransferItem[],
	tombstones: readonly AnnotationTransferItem[],
): AnnotationTransferItem[] {
	if (!tombstones.length) return [...items];
	const keys = new Set(
		tombstones
			.map((item) => customOf(item.annotation).adoptionKey)
			.filter((key): key is string => Boolean(key)),
	);
	const ids = new Set(tombstones.map((item) => item.annotation.id));
	return items
		.filter((item) => {
			const key = customOf(item.annotation).adoptionKey;
			if (key && keys.has(key)) return false;
			return !ids.has(item.annotation.id);
		})
		.concat(tombstones);
}

/**
 * Same-id annotations already exist in the open PDF. Re-importing that id
 * would append a duplicate, so the sidecar values are applied as an update.
 * Adopted entries whose PDFium id changed are matched by `adoptionKey` for
 * the same reason. Agentero-created annotations are not matched that way.
 */
export function planAnnotationItemImport(
	items: readonly AnnotationTransferItem[],
	existing: readonly PdfAnnotationObject[] = [],
	sourcePdfKey: string = MAIN_PDF_KEY,
): AnnotationImportPlan {
	const existingById = new Map(
		existing.map((annotation) => [annotation.id, annotation]),
	);
	const existingByGeometry = new Map<string, PdfAnnotationObject>();
	for (const annotation of existing) {
		if (hasAppMarker(annotation) && !isAdoptedAnnotation(annotation)) continue;
		const key = nativeAdoptionKey(annotation, sourcePdfKey);
		if (key !== null && !existingByGeometry.has(key))
			existingByGeometry.set(key, annotation);
	}
	const imports: AnnotationTransferItem[] = [];
	const annotationOverrides = new Map<string, MarkupAnnotationOverride>();
	const claimed = new Set<string>();
	const collapsedGeometry = new Set<string>();

	for (const item of items) {
		const annotation = item.annotation;
		if (!annotation || isAdoptionTombstone(annotation)) continue;
		const byId = annotation.id ? existingById.get(annotation.id) : undefined;
		const geometryKey =
			!hasAppMarker(annotation) || isAdoptedAnnotation(annotation)
				? sidecarMatchKey(annotation)
				: null;
		if (!byId && geometryKey !== null && collapsedGeometry.has(geometryKey))
			continue;
		const byGeometry =
			geometryKey !== null ? existingByGeometry.get(geometryKey) : undefined;
		const current =
			byId ??
			(byGeometry && !claimed.has(byGeometry.id) ? byGeometry : undefined);
		if (current && current.type === annotation.type) {
			claimed.add(current.id);
			if (geometryKey !== null) collapsedGeometry.add(geometryKey);
			const patch = adoptionOverridePatch(current, annotation);
			if (patch) {
				annotationOverrides.set(`${current.pageIndex}:${current.id}`, {
					pageIndex: current.pageIndex,
					id: current.id,
					patch: patch as Partial<PdfTextMarkupAnnoObject>,
				});
			}
			continue;
		}
		imports.push(item);
	}

	return {
		imports: dedupeAnnotationItems(imports, existing),
		annotationOverrides: [...annotationOverrides.values()],
	};
}

/**
 * Record an edit into the sidecar. PDF annotations are recorded once adoption
 * has stamped them (`known` or `custom.app`); until then a transient id must
 * not be stored on its own.
 */
export function shouldRecordAnnotationEvent(
	annotation: PdfAnnotationObject,
	known: boolean,
	_eventType: string,
	_patch: unknown,
): boolean {
	return known || hasAppMarker(annotation);
}
