/**
 * Persistent character-IR cache for the reflow path.
 *
 * Extraction is the expensive PDFium step that runs before any translation
 * work. The translation sidecar already makes a restart cheap for text, but
 * the character geometry still had to be rebuilt from scratch. This cache
 * stores only the source `ReflowDocument` pages (never translations) under the
 * app cache directory. A page hits when the cache format, IR schema, and
 * algorithm versions match, together with the paper, the PDF bytes, and that
 * page's item and region fingerprints. `layout.json` timestamps, JSON
 * formatting, and fields extraction does not read are not part of the key.
 *
 * One file per page keeps page-only and full-document runs independent. Every
 * file carries its full key in the header; a mismatch, corrupt gzip stream, or
 * unreadable page simply falls back to a fresh extract. Older files for a page
 * are removed only after the new file has been renamed into place. The
 * per-paper cap still drops leftovers that replacement did not reach.
 */

import { appCacheDir, join } from "@tauri-apps/api/path";
import {
	type DirEntry,
	mkdir,
	readDir,
	readFile,
	remove,
	rename,
	stat,
	writeFile,
} from "@tauri-apps/plugin-fs";
import { errorText } from "@/lib/core/error";
import { logger } from "@/lib/core/logger";
import { isTauri } from "@/lib/core/tauri";
import { mapLimit } from "@/lib/core/utils";
import type {
	LayoutTranslateItem,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import {
	gunzipBytes,
	gzipBytes,
	paperSlug,
	pdfSha256,
	sha256Text,
} from "./cache-utils";
import {
	type Box,
	type Character,
	type CharacterCoverage,
	type CharacterDisposition,
	type CharacterStyle,
	type Formula,
	type Paragraph,
	REFLOW_IR_SCHEMA_VERSION,
	type ReflowPage,
} from "./types";

export const REFLOW_IR_CACHE_FORMAT = "agentero.reflow-ir";
/**
 * Bump when this file's header or filename contract changes. Version 2 drops
 * the whole-`layout.json` byte hash; preservation text lives in the page
 * region fingerprint instead. Old files miss the key check and are re-extracted.
 */
export const REFLOW_IR_CACHE_FORMAT_VERSION = 2;
/**
 * Bump whenever extraction, paragraph grouping, formula detection, or coverage
 * changes the IR for the same PDF and layout, even if the persisted shape stays
 * compatible. Old cache files then fail the key check and are re-extracted.
 */
export const REFLOW_IR_ALGORITHM_VERSION = 6;
const CACHE_DIR = "reflow-ir";
/** Bound stale-key accumulation; the app cache directory may also be cleared by the OS. */
const MAX_FILES_PER_PAPER = 96;
// Reads hash and decode pages. The write limit also covers cleanup and pruning.
const READ_CONCURRENCY = 4;
const WRITE_CONCURRENCY = 4;

export type ReflowIrCacheSource = {
	/** Stable paper identifier, usually the vault-relative paper folder. */
	paperKey: string | null | undefined;
	/** Local paper folder containing `source/layout.json`. */
	paperAbsPath: string | null | undefined;
	/** Viewer bytes; keyed by content so a changed PDF never reuses old boxes. */
	pdfBytes: ArrayBuffer | Uint8Array | null | undefined;
	/** Items the current prepare call will turn into paragraphs. */
	items: readonly LayoutTranslateItem[];
	/** Region list the current prepare call uses for formulas/obstacles. */
	regions: readonly PdfLayoutRegion[];
};

/** Cache operations used by `prepareReflowItems`; fakes are used by tests. */
export type ReflowIrCacheStore = {
	/**
	 * Whether new pages may be written to disk. Omitted by test fakes, which
	 * always persist. Reads still reuse files written earlier, so turning the
	 * Settings switch off freezes disk usage without discarding prior work.
	 */
	writesEnabled?: () => boolean;
	read(pageIndexes: readonly number[]): Promise<Map<number, ReflowPage>>;
	write(pages: readonly ReflowPage[]): Promise<void>;
};

export type ReflowIrPageHeader = {
	format: string;
	formatVersion: number;
	schemaVersion: number;
	algorithmVersion: number;
	key: string;
	paperKey: string;
	pdfSha256: string;
	pageIndex: number;
	itemsSha256: string;
	regionsSha256: string;
};

type ReflowIrCacheFile = ReflowIrPageHeader & { page: ReflowPage };
type CacheBase = {
	paperKey: string;
	dir: string;
	pdfSha256: string;
};
type PageIdentity = {
	fileName: string;
	filePath: string;
	header: ReflowIrPageHeader;
};

const boxParts = (box: Box) => [box.x, box.y, box.w, box.h];

/**
 * Fingerprint only what extraction reads from each item. Status, source, and
 * translated text change during a run and must not churn the key.
 */
function itemsFingerprint(items: readonly LayoutTranslateItem[]): string {
	return JSON.stringify(
		items.map((item) => [
			item.id,
			item.pageIndex,
			item.kind,
			item.readingOrder,
			...boxParts(item.bbox),
		]),
	);
}

/**
 * Fields `extractReflowDocument` and `preservedLayoutRegions` actually read.
 * Text, title, caption role, and source font size decide whether a reference,
 * running header, or paper title is kept out of the IR. Bold, italic, caption
 * boxes, and sidecar metadata such as `generatedAt` do not.
 */
function regionsFingerprint(regions: readonly PdfLayoutRegion[]): string {
	return JSON.stringify(
		regions.map((region) => [
			region.id,
			region.pageIndex,
			region.kind,
			region.label,
			region.score,
			region.readingOrder,
			...boxParts(region.rect),
			...boxParts(region.bbox),
			region.text ?? null,
			region.title ?? null,
			region.captionRole ?? null,
			region.sourceStyle?.fontSize ?? null,
		]),
	);
}

function pageCacheKey(
	base: CacheBase,
	pageIndex: number,
	itemsSha256: string,
	regionsSha256: string,
): string {
	return [
		`format=${REFLOW_IR_CACHE_FORMAT_VERSION}`,
		`schema=${REFLOW_IR_SCHEMA_VERSION}`,
		`algorithm=${REFLOW_IR_ALGORITHM_VERSION}`,
		`paper=${base.paperKey}`,
		`pdf=${base.pdfSha256}`,
		`page=${pageIndex}`,
		`items=${itemsSha256}`,
		`regions=${regionsSha256}`,
	].join(":");
}

function groupByPage<T extends { pageIndex: number }>(
	entries: readonly T[],
): Map<number, T[]> {
	const grouped = new Map<number, T[]>();
	for (const entry of entries) {
		const list = grouped.get(entry.pageIndex) ?? [];
		list.push(entry);
		grouped.set(entry.pageIndex, list);
	}
	return grouped;
}

async function resolveBase(
	source: ReflowIrCacheSource,
): Promise<CacheBase | null> {
	const paperKey = source.paperKey?.trim();
	if (
		!isTauri() ||
		!paperKey ||
		!source.paperAbsPath?.trim() ||
		!source.pdfBytes
	)
		return null;
	const [dir, pdfHash] = await Promise.all([
		reflowIrCacheDirectory(paperKey),
		pdfSha256(source.pdfBytes),
	]);
	if (!dir) return null;
	return {
		paperKey,
		dir,
		pdfSha256: pdfHash,
	};
}

/** App-cache directory for one paper key: `reflow-ir/<slug>-<hash>`. */
export async function reflowIrCacheDirectory(
	paperKey: string,
): Promise<string | null> {
	const key = paperKey.trim();
	if (!isTauri() || !key) return null;
	try {
		const paperHash = await sha256Text(key);
		return await join(
			await appCacheDir(),
			CACHE_DIR,
			`${paperSlug(key)}-${paperHash.slice(0, 12)}`,
		);
	} catch (error) {
		logger.warn("pdf.reflow.cache dir failed", { error: errorText(error) });
		return null;
	}
}

/**
 * Build the real cache store. Key material is computed lazily on the first
 * read/write so a prepare call without a paper/layout/PDF never touches disk.
 * `options.writesEnabled` is evaluated per write so the Settings switch
 * applies to a running session.
 */
export function createReflowIrCache(
	source: ReflowIrCacheSource,
	options?: { writesEnabled?: () => boolean },
): ReflowIrCacheStore {
	const canWrite = options?.writesEnabled ?? (() => true);
	const itemsByPage = groupByPage(source.items);
	const regionsByPage = groupByPage(source.regions);
	let base: Promise<CacheBase | null> | undefined;
	const pages = new Map<number, Promise<PageIdentity | null>>();

	const baseIdentity = (): Promise<CacheBase | null> => {
		base ??= resolveBase(source).catch((error) => {
			logger.warn("pdf.reflow.cache key failed", { error: errorText(error) });
			return null;
		});
		return base;
	};

	const pageIdentity = (pageIndex: number): Promise<PageIdentity | null> => {
		const existing = pages.get(pageIndex);
		if (existing) return existing;
		const pending = (async () => {
			const cacheBase = await baseIdentity();
			if (!cacheBase) return null;
			const pageItems = itemsByPage.get(pageIndex) ?? [];
			if (!pageItems.length) return null;
			const pageRegions = regionsByPage.get(pageIndex) ?? [];
			const [itemsSha256, regionsSha256] = await Promise.all([
				sha256Text(itemsFingerprint(pageItems)),
				sha256Text(regionsFingerprint(pageRegions)),
			]);
			const key = pageCacheKey(
				cacheBase,
				pageIndex,
				itemsSha256,
				regionsSha256,
			);
			const keyHash = (await sha256Text(key)).slice(0, 20);
			const fileName = `${pageIndex}-${keyHash}.json.gz`;
			return {
				fileName,
				filePath: await join(cacheBase.dir, fileName),
				header: {
					format: REFLOW_IR_CACHE_FORMAT,
					formatVersion: REFLOW_IR_CACHE_FORMAT_VERSION,
					schemaVersion: REFLOW_IR_SCHEMA_VERSION,
					algorithmVersion: REFLOW_IR_ALGORITHM_VERSION,
					key,
					paperKey: cacheBase.paperKey,
					pdfSha256: cacheBase.pdfSha256,
					pageIndex,
					itemsSha256,
					regionsSha256,
				},
			};
		})().catch((error) => {
			logger.warn("pdf.reflow.cache key failed", {
				page: pageIndex,
				error: errorText(error),
			});
			return null;
		});
		pages.set(pageIndex, pending);
		return pending;
	};

	return {
		writesEnabled: canWrite,
		async read(pageIndexes) {
			const found = new Map<number, ReflowPage>();
			await mapLimit(
				[...new Set(pageIndexes)],
				READ_CONCURRENCY,
				async (pageIndex) => {
					const identity = await pageIdentity(pageIndex);
					if (!identity) return;
					let bytes: Uint8Array;
					try {
						bytes = await readFile(identity.filePath);
					} catch {
						// Missing page cache is a normal miss.
						return;
					}
					const page = await decodeReflowIrCachePage(bytes, identity.header);
					if (page) found.set(pageIndex, page);
					else
						logger.warn("pdf.reflow.cache rejected", {
							page: pageIndex,
							paper: identity.header.paperKey,
						});
				},
			);
			return found;
		},
		async write(cachedPages) {
			if (!canWrite() || !cachedPages.some((p) => itemsByPage.has(p.index)))
				return;
			const cacheBase = await baseIdentity();
			if (!cacheBase) return;
			const { dir } = cacheBase;
			try {
				await mkdir(dir, { recursive: true });
			} catch (error) {
				logger.warn("pdf.reflow.cache write failed", {
					error: errorText(error),
				});
				return;
			}

			// Only replace keys present before this batch. A concurrent translation
			// may publish another key for the same page while we compress it.
			const started = Date.now();
			const previous = await readDir(dir).catch(() => []);
			const written = new Map<number, string>();
			await mapLimit(cachedPages, WRITE_CONCURRENCY, async (page) => {
				const identity = await pageIdentity(page.index);
				if (!identity) return;
				let temp: string | undefined;
				try {
					const payload = await encodeReflowIrCachePage({
						...identity.header,
						page,
					});
					temp = `${identity.filePath}.${crypto.randomUUID()}.tmp`;
					await writeFile(temp, payload);
					await rename(temp, identity.filePath);
					written.set(page.index, identity.fileName);
				} catch (error) {
					if (temp) await remove(temp).catch(() => {});
					logger.warn("pdf.reflow.cache write failed", {
						page: page.index,
						error: errorText(error),
					});
				}
			});
			if (!written.size) return;

			await removeStalePageFiles(dir, previous, written, started);
			await pruneCacheDir(dir);
		},
	};
}

async function removeStalePageFiles(
	dir: string,
	previous: readonly DirEntry[],
	written: ReadonlyMap<number, string>,
	started: number,
): Promise<void> {
	await mapLimit(previous, WRITE_CONCURRENCY, async ({ name, isFile }) => {
		if (!isFile || !name.endsWith(".json.gz")) return;
		const prefix = /^(\d+)-/.exec(name);
		if (!prefix) return;
		const current = written.get(Number(prefix[1]));
		if (!current || current === name) return;
		try {
			const path = await join(dir, name);
			// Skip keys another writer may have refreshed since the snapshot.
			const { mtime } = await stat(path);
			if (mtime && mtime.getTime() < started) await remove(path);
		} catch {
			// Same-page cleanup must not fail a translation.
		}
	});
}

async function pruneCacheDir(directory: string): Promise<void> {
	try {
		const entries = await readDir(directory);
		const files = entries.filter(
			(entry) => entry.isFile && entry.name.endsWith(".json.gz"),
		);
		if (files.length <= MAX_FILES_PER_PAPER) return;
		const dated = await mapLimit(files, WRITE_CONCURRENCY, async (entry) => {
			try {
				const info = await stat(await join(directory, entry.name));
				return { name: entry.name, at: info.mtime?.getTime() ?? 0 };
			} catch {
				return { name: entry.name, at: 0 };
			}
		});
		const stale = dated.sort((a, b) => b.at - a.at).slice(MAX_FILES_PER_PAPER);
		await mapLimit(stale, WRITE_CONCURRENCY, async (entry) =>
			remove(await join(directory, entry.name)).catch(() => {}),
		);
	} catch {
		// Pruning must never fail a translation.
	}
}

export async function encodeReflowIrCachePage(
	file: ReflowIrCacheFile,
): Promise<Uint8Array> {
	const json = new TextEncoder().encode(JSON.stringify(file));
	return gzipBytes(json);
}

export async function decodeReflowIrCachePage(
	bytes: Uint8Array,
	expected: ReflowIrPageHeader,
): Promise<ReflowPage | null> {
	let raw: unknown;
	try {
		raw = JSON.parse(new TextDecoder().decode(await decompress(bytes)));
	} catch {
		return null;
	}
	if (!isObject(raw)) return null;
	const header = parsePageHeader(raw);
	if (!header || !sameHeader(header, expected)) return null;
	const page = parseReflowPage(raw.page);
	return page?.index === header.pageIndex ? page : null;
}

async function decompress(bytes: Uint8Array): Promise<Uint8Array> {
	return gunzipBytes(bytes);
}

function sameHeader(a: ReflowIrPageHeader, b: ReflowIrPageHeader): boolean {
	return (
		a.format === b.format &&
		a.formatVersion === b.formatVersion &&
		a.schemaVersion === b.schemaVersion &&
		a.algorithmVersion === b.algorithmVersion &&
		a.key === b.key &&
		a.paperKey === b.paperKey &&
		a.pdfSha256 === b.pdfSha256 &&
		a.pageIndex === b.pageIndex &&
		a.itemsSha256 === b.itemsSha256 &&
		a.regionsSha256 === b.regionsSha256
	);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isBox(value: unknown): value is Box {
	return (
		isObject(value) &&
		isFiniteNumber(value.x) &&
		isFiniteNumber(value.y) &&
		isFiniteNumber(value.w) &&
		isFiniteNumber(value.h)
	);
}

function isNumberArray(value: unknown): value is number[] {
	return Array.isArray(value) && value.every(isFiniteNumber);
}

function isStyle(value: unknown): value is CharacterStyle {
	if (
		!isObject(value) ||
		typeof value.font !== "string" ||
		!isFiniteNumber(value.size) ||
		typeof value.bold !== "boolean" ||
		typeof value.italic !== "boolean" ||
		!isObject(value.color)
	)
		return false;
	return (
		isFiniteNumber(value.color.r) &&
		isFiniteNumber(value.color.g) &&
		isFiniteNumber(value.color.b)
	);
}

function isCharacter(value: unknown): value is Character {
	if (
		!isObject(value) ||
		!Number.isInteger(value.index) ||
		typeof value.text !== "string" ||
		!isBox(value.box) ||
		!isBox(value.visualBox) ||
		!isStyle(value.style)
	)
		return false;
	if (
		value.clipBoxes !== undefined &&
		!(Array.isArray(value.clipBoxes) && value.clipBoxes.every(isNumberArray))
	)
		return false;
	if (value.renderMode !== undefined && !isFiniteNumber(value.renderMode))
		return false;
	if (value.textAngle !== undefined && !isFiniteNumber(value.textAngle))
		return false;
	if (value.textMatrix !== undefined && !isNumberArray(value.textMatrix))
		return false;
	return value.textObjectId === undefined || isFiniteNumber(value.textObjectId);
}

function isFormula(value: unknown): value is Formula {
	return (
		isObject(value) &&
		typeof value.id === "string" &&
		typeof value.text === "string" &&
		isBox(value.box) &&
		Array.isArray(value.characterIndexes) &&
		value.characterIndexes.every(Number.isInteger) &&
		isFiniteNumber(value.baselineOffset)
	);
}

const dispositions = new Set<CharacterDisposition>([
	"translated",
	"formula",
	"table",
	"excluded",
	"rotated",
	"unresolved",
	"nonpainting",
	"clipped",
]);

function isCoverage(value: unknown): value is CharacterCoverage {
	return (
		isObject(value) &&
		Number.isInteger(value.index) &&
		typeof value.text === "string" &&
		typeof value.disposition === "string" &&
		dispositions.has(value.disposition as CharacterDisposition) &&
		(value.paragraphId === undefined || typeof value.paragraphId === "string")
	);
}

const origins = new Set<NonNullable<Paragraph["origin"]>>([
	"detected",
	"table",
	"fallback",
]);

function isParagraph(value: unknown): value is Paragraph {
	if (
		!isObject(value) ||
		typeof value.id !== "string" ||
		!Number.isInteger(value.pageIndex) ||
		!isBox(value.box) ||
		!Array.isArray(value.characters) ||
		!value.characters.every(isCharacter) ||
		!Array.isArray(value.formulas) ||
		!value.formulas.every(isFormula) ||
		!isObject(value.styles) ||
		!Object.values(value.styles).every(isStyle) ||
		typeof value.source !== "string" ||
		typeof value.protectedText !== "string" ||
		!isStyle(value.style) ||
		!isFiniteNumber(value.firstLineIndent) ||
		typeof value.heading !== "boolean"
	)
		return false;
	if (value.fixedBox !== undefined && typeof value.fixedBox !== "boolean")
		return false;
	if (value.layoutBox !== undefined && !isBox(value.layoutBox)) return false;
	return (
		value.origin === undefined ||
		(typeof value.origin === "string" &&
			origins.has(value.origin as NonNullable<Paragraph["origin"]>))
	);
}

function parseReflowPage(value: unknown): ReflowPage | null {
	if (
		!isObject(value) ||
		!Number.isInteger(value.index) ||
		(value.index as number) < 0 ||
		!isFiniteNumber(value.width) ||
		value.width <= 0 ||
		!isFiniteNumber(value.height) ||
		value.height <= 0 ||
		!Array.isArray(value.paragraphs) ||
		!value.paragraphs.every(isParagraph) ||
		!Array.isArray(value.obstacles) ||
		!value.obstacles.every(isBox)
	)
		return null;
	if (
		value.coverage !== undefined &&
		!(Array.isArray(value.coverage) && value.coverage.every(isCoverage))
	)
		return null;
	const page = value as unknown as ReflowPage;
	if (page.paragraphs.some((paragraph) => paragraph.pageIndex !== page.index))
		return null;
	const characters = new Set<number>();
	for (const paragraph of page.paragraphs) {
		for (const character of paragraph.characters) {
			if (characters.has(character.index)) return null;
			characters.add(character.index);
		}
	}
	return page;
}

function parsePageHeader(
	value: Record<string, unknown>,
): ReflowIrPageHeader | null {
	if (
		value.format !== REFLOW_IR_CACHE_FORMAT ||
		!Number.isInteger(value.formatVersion) ||
		!Number.isInteger(value.schemaVersion) ||
		!Number.isInteger(value.algorithmVersion) ||
		!Number.isInteger(value.pageIndex)
	)
		return null;
	for (const key of [
		"key",
		"paperKey",
		"pdfSha256",
		"itemsSha256",
		"regionsSha256",
	] as const)
		if (typeof value[key] !== "string") return null;
	return value as unknown as ReflowIrPageHeader;
}
