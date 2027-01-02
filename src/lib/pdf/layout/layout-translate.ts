/**
 * Bulk page translation for layout body-text regions (text / abstract / header).
 * Progressive: callers apply each result as soon as it completes.
 */

import {
	commands,
	type Json,
	type LayoutWriteTarget,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { runOnce, waitForAgentTerminal } from "@/lib/agent";
import { errorText } from "@/lib/core/error";
import {
	ERR_TRANSLATE_INDEX_PROMPT_ECHO,
	isIndexPromptEchoError,
	translationContainsIndexPromptEcho,
} from "@/lib/pdf/layout/index-translate-echo";
import { parseBbox } from "@/lib/pdf/layout/layout-index";
import {
	draftChainLayoutSentences,
	draftReflowSentences,
	joinTranslatedDisplays,
	type LayoutSentenceDraft,
	paintSentenceTranslations,
	reflowSentenceValidator,
	splitMergedReflowTranslation,
} from "@/lib/pdf/layout/layout-sentences";
import {
	buildLayoutTranslateChains,
	type LayoutTranslateChain,
} from "@/lib/pdf/layout/layout-translate-source";
import { splitTranslationChunks } from "@/lib/pdf/layout/translation-chunks";
import type {
	LayoutTranslateItem,
	LayoutTranslateRegion,
	LayoutTranslateSentence,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";
import { validReflowTranslation } from "@/lib/pdf/reflow/types";
import {
	reassembleTocTranslation,
	splitTocTranslationParts,
} from "@/lib/pdf/toc";
import { callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { loadSettings } from "@/lib/settings";
import {
	DEFAULT_TRANSLATE_CONCURRENCY,
	normalizeTranslateConcurrency,
} from "@/lib/settings/translate-defaults";
import { runTranslate } from "@/lib/translate";
import { isTranslateTransportError } from "@/lib/translate/errors";
import { langsFromSettings } from "@/lib/translate/lang";
import {
	type MaskedToken,
	maskInlineTokens,
	restoreInlineTokens,
} from "@/lib/translate/mask";
import { resolveConfiguredTranslateAgent } from "@/lib/translate/resolve-agent";
import {
	evictAgentTranslateSessionId,
	getAgentTranslateSessionId,
	setAgentTranslateSessionId,
} from "@/lib/translate/selection/agent-session-cache";
import { TERMINOLOGY_REVISION } from "@/lib/translate/terminology";
import type {
	CommercialTranslateProviderId,
	TranslateProviderId,
	TranslateRunOptions,
	TranslateSettings,
} from "@/lib/translate/types";
import { joinVaultPath, readVaultFile, writeVaultFile } from "@/lib/vault";

/** Parallel MT workers when the provider has no per-provider setting. */
export const LAYOUT_TRANSLATE_CONCURRENCY = DEFAULT_TRANSLATE_CONCURRENCY;

/**
 * Batch-pool size for a full-document run (#1155). Only the OpenAI-compatible
 * provider exposes it; other providers keep the fixed default. Selection
 * translation is a single request and the Agent path stays serial.
 */
export function layoutTranslateConcurrency(
	settings: TranslateSettings,
): number {
	if (settings.provider !== "openaiCompatible") {
		return LAYOUT_TRANSLATE_CONCURRENCY;
	}
	return normalizeTranslateConcurrency(
		settings.providerConfigs.openaiCompatible?.concurrency,
	);
}

/**
 * Consecutive transport failures before a run stops calling the provider.
 *
 * A dead endpoint (expired TLS certificate, DNS failure, blocked route) fails
 * every block the same way. Without this bound a whole-document run keeps
 * issuing doomed requests with the meter pinned near full; three failures is
 * enough to tell an unreachable provider from a single flaky request.
 */
export const LAYOUT_TRANSLATE_PROVIDER_DOWN_FAILURES = 3;

/**
 * Soft cap on the summed payload per batch request. The Host rejects text over
 * 5000 chars (`MAX_TEXT_CHARS`), so keep batches comfortably below it while
 * still grouping ~one double-column page of paragraphs for shared context.
 */
export const LAYOUT_TRANSLATE_BATCH_CHARS = 4500;

/**
 * Streaming batch cap. A stalled block throws away only this much source.
 * One-shot providers keep {@link LAYOUT_TRANSLATE_BATCH_CHARS} and a 30s
 * total deadline. Streaming providers send each block through
 * `translate_text_stream`, timed by silence rather than total duration.
 */
export const LAYOUT_TRANSLATE_STREAM_BATCH_CHARS = 2000;

const INDEX_TRANSLATE_PROVIDERS = new Set<TranslateProviderId>([
	"indextranslate",
	"indextranslate2b",
]);

const STREAMING_LAYOUT_TRANSLATE_PROVIDERS = new Set<TranslateProviderId>([
	"openaiCompatible",
	...INDEX_TRANSLATE_PROVIDERS,
]);

/** Character budget for one bulk request. Agent translation stays on the one-shot cap. */
export function layoutTranslateBatchChars(
	provider: TranslateProviderId,
	agent: boolean,
): number {
	if (agent || !STREAMING_LAYOUT_TRANSLATE_PROVIDERS.has(provider)) {
		return LAYOUT_TRANSLATE_BATCH_CHARS;
	}
	return LAYOUT_TRANSLATE_STREAM_BATCH_CHARS;
}

export const LAYOUT_TRANSLATE_SIDECAR_SCHEMA_VERSION = 2;
export const LAYOUT_TRANSLATE_SIDECAR_FILE = "layout-translate.json";

/**
 * Trailing debounce for the whole-file `layout-translate.json` write. Each
 * translated block used to rewrite the entire sidecar immediately (400+ writes
 * for a long paper); coalescing keeps crash-recovery progress while bounding
 * disk churn. See paper-pipeline-orchestration.md §8.1.
 */
export const LAYOUT_TRANSLATE_WRITE_DEBOUNCE_MS = 500;

/** Pending debounced sidecar writes, keyed by paper folder. */
const translateSidecarWriteTimers = new Map<
	string,
	ReturnType<typeof setTimeout>
>();

export type {
	LayoutTranslateItem,
	LayoutTranslateItemStatus,
	LayoutTranslateRegion,
	LayoutTranslateSentence,
} from "@/lib/pdf/layout/types";

export type LayoutTranslateCacheKey = {
	providerId: TranslateProviderId;
	sourceLang: string;
	targetLang: string;
	serviceKey: string;
	/** Previous development key, computed from the same user configuration. Read-only. */
	legacyServiceKey?: string;
	/** True when the cached document retains blocks translated by another provider/config. */
	mixed?: boolean;
};

export type LayoutTranslateSidecarItem = {
	id: string;
	pageIndex: number;
	bbox: PdfLayoutRegion["bbox"];
	kind: PdfLayoutRegion["kind"];
	readingOrder: number;
	source: string;
	translated: string;
	/** Rules used to generate this block; absent for unknown historical output. */
	terminologyRevision?: string;
	/** Present when this block was paired sentence by sentence. */
	sentences?: LayoutTranslateSentence[];
};

export type LayoutTranslateSidecar = {
	schemaVersion: number;
	source: {
		mode: "pdf-layout-translate";
		partial?: boolean;
		generatedAt: string;
		providerId: TranslateProviderId;
		sourceLang: string;
		targetLang: string;
		serviceKey: string;
		/** Present and true when blocks come from more than one provider/service config. */
		mixed?: boolean;
	};
	items: LayoutTranslateSidecarItem[];
};

export type LayoutTranslateSidecarReadOptions = {
	/**
	 * Match only `sourceLang` and `targetLang`, ignoring provider/service config.
	 * Callers compare the returned sidecar's `source` against the active key.
	 */
	matchLanguageOnly?: boolean;
};

export type LayoutTranslateWriteOptions = {
	target?: LayoutWriteTarget;
	signal?: AbortSignal;
	/**
	 * Page and background runs can write a subset of the document. Preserve
	 * all completed cached blocks when merging that subset.
	 */
	preserveExisting?: boolean;
	/** Full document scope, including blocks outside a single-page write. */
	documentIds?: readonly string[];
};

export {
	isAlgorithmTitleText,
	isAsideTextLayoutLabel,
	isInsideAlgorithmRegion,
	layoutRegionSourceText,
	listTranslatableLayoutRegions,
} from "@/lib/pdf/layout/translatable";

export function toLayoutTranslateItems(
	regions: readonly LayoutTranslateRegion[],
): LayoutTranslateItem[] {
	return regions.map((r) => ({ ...r, status: "pending" as const }));
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** FNV-1a 32-bit fingerprint of the custom translate prompt — cache-busting only. */
function promptFingerprint(prompt: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < prompt.length; i++) {
		h ^= prompt.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36);
}

/**
 * Service identity for the sidecar cache. A non-empty custom prompt appends
 * its fingerprint so changing the prompt re-translates instead of hitting the
 * old cache; empty keeps the prompt-less key byte-identical so existing
 * `layout-translate.json` caches survive upgrades.
 */
export function translateServiceKey(settings: TranslateSettings): string {
	return buildTranslateServiceKey(settings);
}

// Read files already generated by the current development build (#1137).
const PREVIOUS_TERMINOLOGY_REVISION = "ai-abc74818-ecdict-bc015ed-compounds-v4";

function buildTranslateServiceKey(
	settings: TranslateSettings,
	terminologyRevision = "",
): string {
	const providerId = settings.provider;
	const promptSource = [
		terminologyRevision,
		settings.customPrompt,
		settings.customSystem,
		settings.customUser,
	]
		.map((part) => part.trim())
		.filter(Boolean)
		.join("\n");
	const promptPart =
		promptSource.length > 0 ? `:p${promptFingerprint(promptSource)}` : "";
	if (providerId === "agent") {
		return `agent:${settings.agentId || "default"}:${settings.modelId || "default"}${promptPart}`;
	}
	const configs = settings.providerConfigs as Partial<
		Record<
			CommercialTranslateProviderId,
			{
				baseUrl?: string;
				region?: string;
				model?: string;
				extraRequestBody?: string;
			}
		>
	>;
	const config = configs[providerId as CommercialTranslateProviderId];
	if (!config) return `${providerId}${promptPart}`;
	const extra = config.extraRequestBody?.trim() ?? "";
	const optionsPart =
		providerId === "openaiCompatible" && extra
			? `:o${promptFingerprint(extra)}`
			: "";
	return (
		[
			providerId,
			config.baseUrl?.trim() ?? "",
			config.region?.trim() ?? "",
			config.model?.trim() ?? "",
		].join(":") +
		promptPart +
		optionsPart
	);
}

export function currentLayoutTranslateCacheKey(): LayoutTranslateCacheKey {
	const settings = loadSettings();
	const langs = langsFromSettings(settings.translate, i18n.language ?? "en");
	return {
		providerId: settings.translate.provider,
		sourceLang: langs.sourceLang,
		targetLang: langs.targetLang,
		serviceKey: translateServiceKey(settings.translate),
		legacyServiceKey: buildTranslateServiceKey(
			settings.translate,
			PREVIOUS_TERMINOLOGY_REVISION,
		),
	};
}

export function sameLayoutTranslateLanguage(
	a: Pick<LayoutTranslateCacheKey, "sourceLang" | "targetLang">,
	b: Pick<LayoutTranslateCacheKey, "sourceLang" | "targetLang">,
): boolean {
	return a.sourceLang === b.sourceLang && a.targetLang === b.targetLang;
}

export function sameLayoutTranslateCacheKey(
	a: LayoutTranslateCacheKey,
	b: LayoutTranslateCacheKey,
): boolean {
	return (
		!a.mixed &&
		!b.mixed &&
		a.providerId === b.providerId &&
		sameLayoutTranslateLanguage(a, b) &&
		(a.serviceKey === b.serviceKey || a.serviceKey === b.legacyServiceKey)
	);
}

export function layoutTranslateSidecarCacheKey(
	sidecar: LayoutTranslateSidecar,
): LayoutTranslateCacheKey {
	return {
		providerId: sidecar.source.providerId,
		sourceLang: sidecar.source.sourceLang,
		targetLang: sidecar.source.targetLang,
		serviceKey: sidecar.source.serviceKey,
		...(sidecar.source.mixed ? { mixed: true } : {}),
	};
}

export function layoutTranslateSidecarPath(paperAbsPath: string): string {
	return joinVaultPath(
		joinVaultPath(paperAbsPath, "source"),
		LAYOUT_TRANSLATE_SIDECAR_FILE,
	);
}

/**
 * Drop malformed sentence entries. A bad entry does not reject the block or
 * the file; the block simply has fewer pairs, or none.
 */
function parseSidecarSentences(
	value: unknown,
): LayoutTranslateSentence[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: LayoutTranslateSentence[] = [];
	for (const entry of value) {
		if (!isObject(entry)) continue;
		const { quote, source, translated, display } = entry;
		if (typeof quote !== "string" || !quote.trim()) continue;
		if (typeof source !== "string" || !source.trim()) continue;
		if (typeof translated !== "string" || !translated.trim()) continue;
		const sentence: LayoutTranslateSentence = {
			quote,
			source,
			translated: translated.trim(),
		};
		if (
			typeof display === "string" &&
			display.trim() &&
			display.trim() !== sentence.translated
		) {
			sentence.display = display.trim();
		}
		out.push(sentence);
	}
	return out.length > 0 ? out : undefined;
}

function sidecarSentences(
	sentences: readonly LayoutTranslateSentence[] | undefined,
): LayoutTranslateSentence[] | undefined {
	return parseSidecarSentences(sentences);
}

function parseLayoutTranslateSidecarItem(
	value: unknown,
): LayoutTranslateSidecarItem | null {
	if (!isObject(value)) return null;
	const { id, pageIndex, bbox, kind, readingOrder, source, translated } = value;
	if (
		typeof id !== "string" ||
		!isFiniteNumber(pageIndex) ||
		typeof kind !== "string" ||
		!isFiniteNumber(readingOrder) ||
		typeof source !== "string" ||
		typeof translated !== "string" ||
		!translated.trim()
	) {
		return null;
	}
	const parsedBbox = parseBbox(bbox);
	if (!parsedBbox) return null;
	const item: LayoutTranslateSidecarItem = {
		id,
		pageIndex,
		bbox: parsedBbox,
		kind: kind as PdfLayoutRegion["kind"],
		readingOrder,
		source,
		translated,
	};
	if (typeof value.terminologyRevision === "string")
		item.terminologyRevision = value.terminologyRevision;
	const sentences = parseSidecarSentences(value.sentences);
	if (sentences) item.sentences = sentences;
	return item;
}

export function parseLayoutTranslateSidecar(
	raw: unknown,
	expectedKey?: LayoutTranslateCacheKey,
	options?: LayoutTranslateSidecarReadOptions,
): LayoutTranslateSidecar | null {
	if (!isObject(raw)) return null;
	if (raw.schemaVersion !== LAYOUT_TRANSLATE_SIDECAR_SCHEMA_VERSION)
		return null;
	if (!isObject(raw.source) || raw.source.mode !== "pdf-layout-translate") {
		return null;
	}
	const { generatedAt, providerId, sourceLang, targetLang, serviceKey } =
		raw.source;
	if (
		typeof generatedAt !== "string" ||
		typeof providerId !== "string" ||
		typeof sourceLang !== "string" ||
		typeof targetLang !== "string" ||
		typeof serviceKey !== "string"
	) {
		return null;
	}
	const mixed = raw.source.mixed === true;
	const key: LayoutTranslateCacheKey = {
		providerId: providerId as TranslateProviderId,
		sourceLang,
		targetLang,
		serviceKey,
		...(mixed ? { mixed: true } : {}),
	};
	if (expectedKey) {
		const matched = options?.matchLanguageOnly
			? sameLayoutTranslateLanguage(key, expectedKey)
			: sameLayoutTranslateCacheKey(key, expectedKey);
		if (!matched) return null;
	}
	if (!Array.isArray(raw.items)) return null;
	const legacyRevision =
		serviceKey === expectedKey?.legacyServiceKey
			? PREVIOUS_TERMINOLOGY_REVISION
			: undefined;
	const parsed = raw.items.map((value) => {
		const item = parseLayoutTranslateSidecarItem(value);
		if (item && !item.terminologyRevision && legacyRevision)
			item.terminologyRevision = legacyRevision;
		return item;
	});
	if (parsed.some((item) => !item)) return null;
	// A prompt echo is one bad block, not a corrupt file. Drop it so the next
	// run translates that block again and keeps every other cached block.
	const items = (parsed as LayoutTranslateSidecarItem[]).filter(
		(item) => !sidecarTranslationHasPromptEcho(item),
	);
	return {
		schemaVersion: LAYOUT_TRANSLATE_SIDECAR_SCHEMA_VERSION,
		source: {
			mode: "pdf-layout-translate",
			generatedAt,
			providerId: key.providerId,
			sourceLang,
			targetLang,
			serviceKey,
			...(mixed ? { mixed: true } : {}),
		},
		items,
	};
}

function sidecarTranslationHasPromptEcho(item: {
	translated: string;
	sentences?: readonly { translated: string; display?: string }[];
}): boolean {
	if (translationContainsIndexPromptEcho(item.translated)) return true;
	return (item.sentences ?? []).some(
		(sentence) =>
			translationContainsIndexPromptEcho(sentence.translated) ||
			(sentence.display != null &&
				translationContainsIndexPromptEcho(sentence.display)),
	);
}

export async function readLayoutTranslateSidecar(
	paperAbsPath: string | null | undefined,
	key: LayoutTranslateCacheKey,
	options?: LayoutTranslateSidecarReadOptions,
): Promise<LayoutTranslateSidecar | null> {
	if (!paperAbsPath) return null;
	try {
		const text = await readVaultFile(layoutTranslateSidecarPath(paperAbsPath));
		return parseLayoutTranslateSidecar(JSON.parse(text), key, options);
	} catch {
		return null;
	}
}

export function applyLayoutTranslateSidecar(
	items: readonly LayoutTranslateItem[],
	sidecar: LayoutTranslateSidecar | null,
	options?: {
		requireReflowSentencePairs?: boolean;
		contextItems?: readonly LayoutTranslateItem[];
	},
): LayoutTranslateItem[] {
	if (!sidecar?.items.length) return items.map((it) => ({ ...it }));
	const byId = new Map(sidecar.items.map((item) => [item.id, item]));
	const applied = items.map((item) => {
		const cached = byId.get(item.id);
		if (!cached || cached.source !== item.source) return { ...item };
		if (sidecarTranslationHasPromptEcho(cached)) {
			return {
				...item,
				status: "pending" as const,
				translated: undefined,
				sentences: undefined,
				error: undefined,
			};
		}
		if (
			item.reflow &&
			!validReflowTranslation(item.reflow, cached.translated.trim())
		)
			return pendingLayoutTranslateItem(item);
		return {
			...item,
			status: "done" as const,
			translated: cached.translated.trim(),
			sentences: cached.sentences,
			terminologyRevision: cached.terminologyRevision,
			error: undefined,
		};
	});
	if (!options?.requireReflowSentencePairs) return applied;
	return invalidateStaleChainSentencePairs(applied, options.contextItems);
}

function pendingLayoutTranslateItem(
	item: LayoutTranslateItem,
): LayoutTranslateItem {
	return {
		...item,
		status: "pending",
		translated: undefined,
		sentences: undefined,
		error: undefined,
	};
}

/**
 * Sentence cuts changed, or a multi-sentence reflow block was cached without
 * pairs. A single whole-block translation with no pairs stays cached.
 */
function reflowSentencePairsStale(
	drafts: readonly { quote: string }[],
	cached: readonly { quote: string }[] | undefined,
): boolean {
	const stored = cached ?? [];
	if (stored.length === 0) return drafts.length > 1;
	if (drafts.length !== stored.length) return true;
	return drafts.some((draft, index) => draft.quote !== stored[index]?.quote);
}

/** Quotes painted across a chain, skipping a sentence repeated on the next box. */
function cachedChainQuotes(members: readonly LayoutTranslateItem[]): string[] {
	const quotes: string[] = [];
	const seen = new Set<string>();
	for (const member of members) {
		for (const sentence of member.sentences ?? []) {
			if (seen.has(sentence.quote)) continue;
			seen.add(sentence.quote);
			quotes.push(sentence.quote);
		}
	}
	return quotes;
}

/**
 * Order items + optional read-only context items in reading order, keeping a
 * WeakSet marking which cloned entries are context-only.
 */
function combineWithContext(
	items: readonly LayoutTranslateItem[],
	contextItems?: readonly LayoutTranslateItem[],
): {
	combined: LayoutTranslateItem[];
	contextSet: WeakSet<LayoutTranslateItem>;
} {
	const contextSet = new WeakSet<LayoutTranslateItem>();
	if (!contextItems?.length) return { combined: [...items], contextSet };
	const existingIds = new Set(items.map((item) => item.id));
	const clones: LayoutTranslateItem[] = [];
	for (const ctx of contextItems) {
		if (existingIds.has(ctx.id)) continue;
		const clone = { ...ctx };
		contextSet.add(clone);
		clones.push(clone);
	}
	if (clones.length === 0) return { combined: [...items], contextSet };
	const combined = [...items, ...clones].sort(
		(a, b) =>
			a.pageIndex - b.pageIndex ||
			a.readingOrder - b.readingOrder ||
			a.bbox.y - b.bbox.y ||
			a.bbox.x - b.bbox.x,
	);
	return { combined, contextSet };
}

/**
 * Invalidate stale cached sentence splits for every chain (both reflow and
 * non-reflow). A single whole-block reflow translation with no pairs stays
 * cached; multi-sentence reflow blocks and cross-page continuation chains
 * whose stored quotes no longer match `draftChainLayoutSentences` re-run.
 */
function invalidateStaleChainSentencePairs(
	items: readonly LayoutTranslateItem[],
	contextItems?: readonly LayoutTranslateItem[],
): LayoutTranslateItem[] {
	const { combined, contextSet } = combineWithContext(items, contextItems);
	const stale = new Set<string>();
	for (const chain of buildLayoutTranslateChains(combined)) {
		const realMembers = chain.members.filter(
			(member) => !contextSet.has(member),
		);
		if (realMembers.length === 0) continue;
		if (realMembers.every((member) => member.status !== "done")) continue;
		const drafts = draftChainLayoutSentences(chain.members);
		const isSingleReflow =
			chain.members.length === 1 && Boolean(chain.members[0]?.reflow);
		if (isSingleReflow) {
			const member = chain.members[0] as LayoutTranslateItem;
			if (reflowSentencePairsStale(drafts, member.sentences)) {
				stale.add(member.id);
			}
			continue;
		}
		// Only inspect drafts that overlap at least one real member (context-only
		// neighbors may not be hydrated in single-page mode).
		const relevantDrafts = drafts.filter((draft) =>
			draft.spans.some((span) => {
				const member = chain.members[span.memberIndex];
				return member !== undefined && !contextSet.has(member);
			}),
		);
		const cached = cachedChainQuotes(realMembers);
		if (cached.length === 0) {
			if (
				realMembers.some(
					(member) =>
						member.status === "done" &&
						member.reflow &&
						draftReflowSentences(member.reflow).length > 1,
				)
			) {
				for (const member of realMembers) stale.add(member.id);
			}
			continue;
		}
		const mismatch =
			relevantDrafts.length !== cached.length ||
			relevantDrafts.some((draft, index) => draft.quote !== cached[index]);
		if (!mismatch) continue;
		for (const member of realMembers) stale.add(member.id);
	}
	if (stale.size === 0) return [...items];
	return items.map((item) =>
		stale.has(item.id) ? pendingLayoutTranslateItem(item) : item,
	);
}

/** Cached translations recovered from `layout-translate.json`, plus what is left. */
export type LayoutTranslateCacheHydration = {
	items: LayoutTranslateItem[];
	/** Blocks with a non-empty translation after applying the sidecar. */
	cachedCount: number;
	/** Blocks whose translation is still empty; the partial-translate scope. */
	pendingRequired: number;
	/** At least one block already had a translation (cached or carried over). */
	fromCache: boolean;
};

/**
 * Apply a sidecar to the full block list and report what the UI must show.
 *
 * This is the single place both translation entrypoints hydrate a cache, so a
 * stopped/partially failed document renders the same `{ items, pendingRequired }`
 * regardless of which mode opened it. Callers decide the job status: no cache
 * keeps the normal translate flow, a complete cache renders immediately, and a
 * cache with gaps renders immediately as partial without a network request.
 */
export function hydrateLayoutTranslateItems(
	items: readonly LayoutTranslateItem[],
	sidecar: LayoutTranslateSidecar | null,
	options?: {
		requireReflowSentencePairs?: boolean;
		contextItems?: readonly LayoutTranslateItem[];
	},
): LayoutTranslateCacheHydration {
	const hydrated = applyLayoutTranslateSidecar(items, sidecar, options);
	let cachedCount = 0;
	for (const item of hydrated) {
		if (item.translated?.trim()) cachedCount += 1;
	}
	return {
		items: hydrated,
		cachedCount,
		pendingRequired: hydrated.length - cachedCount,
		fromCache: cachedCount > 0,
	};
}

/** Blocks that still have no translation, in reading order. */
export function countPendingLayoutTranslateItems(
	items: readonly LayoutTranslateItem[],
): number {
	let pending = 0;
	for (const item of items) {
		if (!item.translated?.trim()) pending += 1;
	}
	return pending;
}

/** 1-based inclusive page span of untranslated blocks, for the partial hint. */
export function layoutTranslatePendingPageRange(
	items: readonly LayoutTranslateItem[],
): { start: number; end: number } | null {
	let first = Number.POSITIVE_INFINITY;
	let last = Number.NEGATIVE_INFINITY;
	for (const item of items) {
		if (item.translated?.trim()) continue;
		first = Math.min(first, item.pageIndex);
		last = Math.max(last, item.pageIndex);
	}
	return Number.isFinite(first) && Number.isFinite(last)
		? { start: first + 1, end: last + 1 }
		: null;
}

export async function writeLayoutTranslateSidecar(
	paperAbsPath: string | null | undefined,
	key: LayoutTranslateCacheKey,
	items: readonly LayoutTranslateItem[],
	options: LayoutTranslateWriteOptions = {},
): Promise<void> {
	if (!paperAbsPath || options.signal?.aborted) return;
	const done = items
		.filter(
			(item) =>
				item.status === "done" &&
				Boolean(item.translated?.trim()) &&
				!sidecarTranslationHasPromptEcho({
					translated: item.translated ?? "",
					sentences: item.sentences,
				}),
		)
		.map((item): LayoutTranslateSidecarItem => {
			const written: LayoutTranslateSidecarItem = {
				id: item.id,
				pageIndex: item.pageIndex,
				bbox: item.bbox,
				kind: item.kind,
				readingOrder: item.readingOrder,
				source: item.source,
				translated: item.translated?.trim() ?? "",
			};
			if (item.terminologyRevision)
				written.terminologyRevision = item.terminologyRevision;
			const sentences = sidecarSentences(item.sentences);
			if (sentences) written.sentences = sentences;
			return written;
		});
	const localTauri = isTauri() && !paperAbsPath.startsWith("remote:");
	// On Tauri local full-document writes, Rust merges under CACHE_WRITE so
	// skipping the JS read/merge avoids double full-file parsing and IPC bloat.
	const mergeInJs =
		Boolean(options.preserveExisting) &&
		(!localTauri || Boolean(options.documentIds));
	const merged = new Map<string, LayoutTranslateSidecarItem>();
	const doneIds = mergeInJs ? new Set(done.map((item) => item.id)) : null;
	let retainedExistingOnly = false;
	let existingKey: LayoutTranslateCacheKey | null = null;
	// Include same-language blocks from prior runs (including another provider)
	// when preserving existing entries; full retranslations pass preserveExisting: false.
	if (mergeInJs && doneIds) {
		const existing = await readLayoutTranslateSidecar(paperAbsPath, key, {
			matchLanguageOnly: true,
		});
		if (existing?.source) {
			existingKey = layoutTranslateSidecarCacheKey(existing);
		}
		for (const item of existing?.items ?? []) {
			if (!doneIds.has(item.id)) retainedExistingOnly = true;
			merged.set(item.id, item);
		}
	}
	for (const item of done) {
		merged.set(item.id, item);
	}
	const mixed =
		Boolean(key.mixed) ||
		(mergeInJs &&
			retainedExistingOnly &&
			existingKey !== null &&
			!sameLayoutTranslateCacheKey(existingKey, key));
	const sidecar: LayoutTranslateSidecar = {
		schemaVersion: LAYOUT_TRANSLATE_SIDECAR_SCHEMA_VERSION,
		source: {
			mode: "pdf-layout-translate",
			partial: options.documentIds
				? options.documentIds.some((id) => !merged.has(id))
				: done.length < items.length,
			generatedAt: new Date().toISOString(),
			providerId: key.providerId,
			sourceLang: key.sourceLang,
			targetLang: key.targetLang,
			serviceKey: key.serviceKey,
			...(mixed ? { mixed: true } : {}),
		},
		items: [...merged.values()].sort(
			(a, b) =>
				a.pageIndex - b.pageIndex ||
				a.readingOrder - b.readingOrder ||
				a.bbox.y - b.bbox.y ||
				a.bbox.x - b.bbox.x,
		),
	};
	if (options.signal?.aborted) return;
	if (localTauri) {
		await callCommand(() =>
			commands.layoutTranslateCacheWrite({
				paperAbsPath,
				target: options.target ?? null,
				sidecar: sidecar as unknown as Json,
				preserveExisting: options.preserveExisting ?? false,
			}),
		);
		return;
	}
	await writeVaultFile(
		layoutTranslateSidecarPath(paperAbsPath),
		`${JSON.stringify(sidecar)}\n`,
	);
}

export function hasPendingLayoutTranslateItems(
	items: readonly LayoutTranslateItem[],
): boolean {
	return items.some(
		(item) => item.status !== "done" || !item.translated?.trim(),
	);
}

const pendingSidecarWrites = new Map<
	string,
	{
		key: LayoutTranslateCacheKey;
		items: readonly LayoutTranslateItem[];
		options: LayoutTranslateWriteOptions;
	}
>();

function mergePendingSidecarWrite(
	paper: string,
	key: LayoutTranslateCacheKey,
	items: readonly LayoutTranslateItem[],
	options: LayoutTranslateWriteOptions,
): { key: LayoutTranslateCacheKey; items: readonly LayoutTranslateItem[] } {
	const pending = pendingSidecarWrites.get(paper);
	if (
		!pending ||
		pending.options.signal?.aborted ||
		pending.options.target?.identity !== options.target?.identity ||
		!options.preserveExisting ||
		!pending.options.preserveExisting ||
		!sameLayoutTranslateLanguage(pending.key, key)
	)
		return { key, items };
	const incomingDoneIds = new Set(
		items.filter((item) => item.status === "done").map((item) => item.id),
	);
	let retainedPendingOnly = false;
	const merged = new Map<string, LayoutTranslateItem>();
	for (const item of pending.items) {
		if (item.status !== "done") continue;
		if (!incomingDoneIds.has(item.id)) retainedPendingOnly = true;
		merged.set(item.id, item);
	}
	for (const item of items)
		if (item.status === "done") merged.set(item.id, item);
	const mixed =
		Boolean(key.mixed) ||
		(retainedPendingOnly && !sameLayoutTranslateCacheKey(pending.key, key));
	return {
		key: mixed && !key.mixed ? { ...key, mixed: true } : key,
		items: [...merged.values()],
	};
}

export function persistLayoutTranslateSidecarBestEffort(
	paperAbsPath: string | null | undefined,
	key: LayoutTranslateCacheKey,
	items: readonly LayoutTranslateItem[],
	options: LayoutTranslateWriteOptions = {},
): void {
	if (!paperAbsPath || options.signal?.aborted) return;
	const owner = options.target?.jobId ?? paperAbsPath;
	const pending = translateSidecarWriteTimers.get(owner);
	if (pending) clearTimeout(pending);
	const merged = mergePendingSidecarWrite(owner, key, items, options);
	pendingSidecarWrites.set(owner, {
		key: merged.key,
		items: merged.items,
		options,
	});
	const timer = setTimeout(() => {
		translateSidecarWriteTimers.delete(owner);
		const pending = pendingSidecarWrites.get(owner);
		pendingSidecarWrites.delete(owner);
		if (!pending || pending.options.signal?.aborted) return;
		void writeLayoutTranslateSidecar(
			paperAbsPath,
			pending.key,
			pending.items,
			pending.options,
		).catch((error) => {
			logger.warn("layout translate cache write failed", {
				error: errorText(error),
			});
		});
	}, LAYOUT_TRANSLATE_WRITE_DEBOUNCE_MS);
	translateSidecarWriteTimers.set(owner, timer);
}

/**
 * Flush a finished run's sidecar immediately, cancelling its pending debounce.
 * A page toggle issued right after the run must be able to read the blocks
 * that just completed instead of starting a second translation pass.
 */
export async function flushLayoutTranslateSidecar(
	paperAbsPath: string | null | undefined,
	key: LayoutTranslateCacheKey,
	items: readonly LayoutTranslateItem[],
	options: LayoutTranslateWriteOptions = {},
): Promise<void> {
	if (!paperAbsPath || options.signal?.aborted) return;
	const owner = options.target?.jobId ?? paperAbsPath;
	const pending = translateSidecarWriteTimers.get(owner);
	if (pending) clearTimeout(pending);
	translateSidecarWriteTimers.delete(owner);
	const merged = mergePendingSidecarWrite(owner, key, items, options);
	pendingSidecarWrites.delete(owner);
	await writeLayoutTranslateSidecar(
		paperAbsPath,
		merged.key,
		merged.items,
		options,
	).catch((error) => {
		if (options.target?.jobId) throw error;
		logger.warn("layout translate cache write failed", {
			error: errorText(error),
		});
	});
}

/** Paint-relevant identity of one bucket slot (id, progress, partial text). */
function sameLayoutTranslateBucketSlot(
	before: LayoutTranslateItem | undefined,
	after: LayoutTranslateItem,
): boolean {
	return (
		before !== undefined &&
		before.id === after.id &&
		before.status === after.status &&
		before.translated === after.translated &&
		before.reflow === after.reflow &&
		before.reflowPreview === after.reflowPreview &&
		before.reflowPreviewSources === after.reflowPreviewSources &&
		before.reflowLayout === after.reflowLayout &&
		sentencePaintKey(before) === sentencePaintKey(after)
	);
}

function sentencePaintKey(item: LayoutTranslateItem): string {
	return (item.sentences ?? [])
		.map(
			(sentence) =>
				`${sentence.quote}\0${sentence.display ?? sentence.translated}`,
		)
		.join("\n");
}

/**
 * Bucket job items by page so each page overlay reads its own list instead of
 * filtering the whole job. When `previous` is given, a bucket whose
 * paint-relevant contents are unchanged reuses the previous array identity, so
 * memoized page overlays bail out while the streaming job only touches the
 * page currently translating.
 */
export function groupLayoutTranslateItemsByPage(
	items: readonly LayoutTranslateItem[],
	previous?: ReadonlyMap<number, readonly LayoutTranslateItem[]>,
): ReadonlyMap<number, readonly LayoutTranslateItem[]> {
	const grouped = new Map<number, LayoutTranslateItem[]>();
	for (const item of items) {
		const bucket = grouped.get(item.pageIndex);
		if (bucket) bucket.push(item);
		else grouped.set(item.pageIndex, [item]);
	}
	if (!previous) return grouped;
	const next: Map<number, readonly LayoutTranslateItem[]> = new Map(grouped);
	for (const [pageIndex, bucket] of grouped) {
		const prev = previous.get(pageIndex);
		if (
			prev &&
			prev.length === bucket.length &&
			bucket.every((item, i) => sameLayoutTranslateBucketSlot(prev[i], item))
		) {
			next.set(pageIndex, prev);
		}
	}
	return next;
}

/** Non-streaming Agent runner for bulk layout translate (settings provider=agent). */
async function resolveLayoutTranslateAgentOpts(options: {
	paperKey: string | null | undefined;
	vaultPath: string | null | undefined;
}): Promise<TranslateRunOptions | undefined> {
	const settings = loadSettings();
	if (settings.translate.provider !== "agent") return undefined;
	const resolved = await resolveConfiguredTranslateAgent();
	if (!resolved.agentId) {
		throw new Error("No Agent configured for translation");
	}
	const agentId = resolved.agentId;
	const modelId = resolved.modelId;
	const { paperKey, vaultPath } = options;
	return {
		agent: {
			runOnce: async (prompt: string) => {
				const cachedSessionId = getAgentTranslateSessionId(
					paperKey,
					agentId,
					modelId,
				);
				try {
					const { result } = await waitForAgentTerminal(
						() =>
							runOnce({
								prompt,
								agentId,
								modelId,
								sessionId: cachedSessionId ?? undefined,
								vaultPath: vaultPath ?? undefined,
								workflow: "translate",
								permissionMode: "auto",
								hideFromChatHistory: true,
							}),
						{ fallbackError: "Agent translation failed" },
					);
					if (result.providerSessionId && result.stopReason !== "cancelled") {
						setAgentTranslateSessionId(
							paperKey,
							agentId,
							modelId,
							result.providerSessionId,
						);
					}
					return (result.content ?? "").trim();
				} catch (error) {
					evictAgentTranslateSessionId(paperKey, agentId, modelId);
					throw error;
				}
			},
		},
	};
}

/**
 * Marker used to number sentences inside a batch payload, e.g. `[[1]] …`.
 * Double brackets distinguish it from single-bracket citations (`[1]`) that the
 * translation may legitimately contain.
 */
const TRANSLATE_BATCH_MARKER_RE = /(\[{2}|［{2})\s*(\d+)\s*(\]{2}|］{2})/g;

/** Anything batchable: a single region or a joined paragraph chain. */
type TranslateUnit = { source: string };

/** Projected payload length of a batch (matches {@link buildNumberedPayload}). */
function batchPayloadLength(batch: readonly TranslateUnit[]): number {
	if (batch.length === 0) return 0;
	if (batch.length === 1) return batch[0]?.source.length ?? 0;
	let total = 0;
	batch.forEach((unit, i) => {
		total += `[[${i + 1}]] `.length + unit.source.length;
		if (i > 0) total += 2; // "\n\n"
	});
	return total;
}

/**
 * Group units (already in reading order) into batches whose combined payload
 * stays under `maxChars`. Oversized units are kept alone and split by the
 * transport. Batches may span adjacent pages; results are mapped back per
 * unit, so positions are unaffected.
 */
export function buildTranslateBatches<T extends TranslateUnit>(
	units: readonly T[],
	maxChars = LAYOUT_TRANSLATE_BATCH_CHARS,
): T[][] {
	const batches: T[][] = [];
	let current: T[] = [];
	for (const unit of units) {
		const candidate = [...current, unit];
		if (current.length > 0 && batchPayloadLength(candidate) > maxChars) {
			batches.push(current);
			current = [unit];
		} else {
			current = candidate;
		}
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

/** Join a batch into one numbered payload; a lone unit is sent as-is. */
export function buildNumberedPayload(batch: readonly TranslateUnit[]): string {
	if (batch.length === 1) return batch[0]?.source ?? "";
	return batch.map((unit, i) => `[[${i + 1}]] ${unit.source}`).join("\n\n");
}

const RESIDUE_STRIP_RE =
	/\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|`[^`\n]+`|https?:\/\/\S+|⟦\d+⟧|⟪\/?[A-Za-z]+\d+⟫|\[{2}\d+\]{2}|\[\d+(?:[,\s–-]+\d+)*\]/gu;
const WORD_BOUNDARY_BEFORE = "(?<![A-Za-z0-9_./\\\\:@=-])";
const WORD_BOUNDARY_AFTER = "(?![A-Za-z0-9_/\\\\:@=-]|\\.[A-Za-z0-9_])";
const COMPLETE_SOURCE_WORD_RE = new RegExp(
	`${WORD_BOUNDARY_BEFORE}[A-Za-z]{3,}${WORD_BOUNDARY_AFTER}`,
	"gu",
);
const LOWERCASE_PHRASE_RE = new RegExp(
	`${WORD_BOUNDARY_BEFORE}[a-z]{3,}(?:\\s+[a-z]{3,})+${WORD_BOUNDARY_AFTER}`,
	"gu",
);
const LOWERCASE_LONG_WORD_RE = new RegExp(
	`${WORD_BOUNDARY_BEFORE}[a-z]{6,}${WORD_BOUNDARY_AFTER}`,
	"gu",
);

/**
 * Conservatively detect untranslated lowercase English prose left inside a
 * Chinese translation (e.g. Index-Translate numbered batches leaving words like
 * `photonics` or phrases like `nonlinear optics`). Matches complete words and
 * contiguous source phrases case-insensitively on the source side (avoiding
 * identifier internals), while ignoring protected tokens, math, URLs, inline
 * code, citations, uppercase acronyms, and TitleCase names in the translation.
 */
export function hasUntranslatedEnglishResidue(
	source: string,
	translated: string,
	targetLang: string,
): boolean {
	if (!/^zh\b/i.test(targetLang.trim())) return false;
	const cleanSource = source.replace(RESIDUE_STRIP_RE, " ");
	const cleanTranslated = translated.replace(RESIDUE_STRIP_RE, " ");
	const sourceWords = new Set(
		Array.from(cleanSource.matchAll(COMPLETE_SOURCE_WORD_RE), (m) =>
			m[0].toLowerCase(),
		),
	);
	if (sourceWords.size === 0) return false;
	const normalizedSource = ` ${cleanSource
		.replace(/[^A-Za-z0-9_./\\:@=\s-]+/gu, " | ")
		.toLowerCase()
		.replace(/\s+/gu, " ")
		.trim()} `;
	for (const match of cleanTranslated.matchAll(LOWERCASE_PHRASE_RE)) {
		const phrase = match[0].replace(/\s+/gu, " ");
		if (normalizedSource.includes(` ${phrase} `)) return true;
	}
	for (const match of cleanTranslated.matchAll(LOWERCASE_LONG_WORD_RE)) {
		if (sourceWords.has(match[0])) return true;
	}
	return false;
}

/**
 * Split a numbered translation back into `expected` segments by `[[n]]` markers.
 * Returns null when markers are missing/out of order or any segment is empty, so
 * the caller can fall back to translating each sentence individually.
 */
export function parseNumberedTranslation(
	result: string,
	expected: number,
): string[] | null {
	const trimmed = result.trim();
	if (expected <= 1) return trimmed ? [trimmed] : null;
	const markers: { n: number; start: number; end: number }[] = [];
	const re = new RegExp(TRANSLATE_BATCH_MARKER_RE.source, "g");
	let m = re.exec(trimmed);
	while (m !== null) {
		markers.push({
			n: Number(m[2]),
			start: m.index,
			end: m.index + m[0].length,
		});
		m = re.exec(trimmed);
	}
	if (markers.length !== expected || trimmed.slice(0, markers[0]?.start).trim())
		return null;
	const chosen = markers.slice(0, expected);
	for (let i = 0; i < expected; i++) {
		if (chosen[i]?.n !== i + 1) return null;
	}
	const segments: string[] = [];
	for (let i = 0; i < expected; i++) {
		const cur = chosen[i];
		if (!cur) return null;
		const nextStart = i + 1 < expected ? chosen[i + 1]?.start : trimmed.length;
		const seg = trimmed.slice(cur.end, nextStart ?? trimmed.length).trim();
		if (!seg) return null;
		segments.push(seg);
	}
	return segments;
}

/**
 * Translate regions with bounded concurrency. Invokes `onUpdate` after each
 * batch settles so the UI can paint overlays progressively.
 *
 * Continuation fragments are still chained, then cut into sentences on the
 * text-layer strings. Each sentence is one numbered unit. A sentence that
 * spans boxes is split back only within itself. If any sentence in a chain
 * fails, that chain does not store sentence pairs.
 */
export async function runLayoutRegionTranslate(options: {
	items: LayoutTranslateItem[];
	/**
	 * Optional read-only neighbor blocks used solely to keep cross-page
	 * continuation sentences intact during single-page translation runs.
	 * Context items are never mutated, returned, or published via `onUpdate`.
	 */
	contextItems?: readonly LayoutTranslateItem[];
	signal?: AbortSignal;
	concurrency?: number;
	onUpdate: (items: LayoutTranslateItem[]) => void;
	paperKey?: string | null;
	vaultPath?: string | null;
}): Promise<LayoutTranslateItem[]> {
	const started = performance.now();
	let firstResult = false;
	const translateSettings = loadSettings().translate;
	const agentOpts = await resolveLayoutTranslateAgentOpts({
		paperKey: options.paperKey,
		vaultPath: options.vaultPath,
	});
	// Agent is heavy — serialize; MT keeps the configured/small pool.
	const concurrency = Math.max(
		1,
		agentOpts
			? 1
			: (options.concurrency ?? layoutTranslateConcurrency(translateSettings)),
	);
	const items = options.items.map((it) => ({ ...it }));
	const { combined, contextSet } = combineWithContext(
		items,
		options.contextItems,
	);
	const isContext = (member: LayoutTranslateItem | undefined): boolean =>
		member !== undefined && contextSet.has(member);
	const signal = options.signal;
	const targetLang = langsFromSettings(
		translateSettings,
		i18n.language ?? "en",
	).targetLang;
	const batchChars = layoutTranslateBatchChars(
		translateSettings.provider,
		Boolean(agentOpts),
	);
	const streamBatch = batchChars === LAYOUT_TRANSLATE_STREAM_BATCH_CHARS;

	type SentenceSlot = {
		state: "pending" | "ok" | "fail" | "fallback";
		text: string;
		/** Per-span translated slices when a merged reflow draft fell back. */
		fallbackSlices?: Map<number, string>;
	};
	type ChainJob = {
		chain: LayoutTranslateChain;
		drafts: LayoutSentenceDraft[];
		slots: SentenceSlot[];
	};
	type SentenceUnit = {
		source: string;
		tokens: MaskedToken[];
		formatTranslated?: (text: string) => string;
		validateReflow?: (text: string) => boolean;
		job: ChainJob;
		draftIndex: number;
	};

	const draftTouchesRealMember = (
		chain: LayoutTranslateChain,
		draft: LayoutSentenceDraft,
	) => draft.spans.some((span) => !isContext(chain.members[span.memberIndex]));
	const realMembersOf = (chain: LayoutTranslateChain) =>
		chain.members.filter((member) => !isContext(member));

	const units: SentenceUnit[] = [];
	const readyJobs: ChainJob[] = [];
	for (const chain of buildLayoutTranslateChains(combined).filter((chain) => {
		const real = realMembersOf(chain);
		return real.length > 0 && hasPendingLayoutTranslateItems(real);
	})) {
		const drafts = draftChainLayoutSentences(chain.members);
		if (drafts.length === 0) {
			for (const member of realMembersOf(chain)) {
				member.status = "error";
				member.error = "Empty translation result";
				member.sentences = undefined;
			}
			continue;
		}
		const job: ChainJob = {
			chain,
			drafts,
			slots: drafts.map((draft) =>
				draftTouchesRealMember(chain, draft)
					? { state: "pending", text: "" }
					: { state: "ok", text: "" },
			),
		};
		drafts.forEach((draft, draftIndex) => {
			if (!draftTouchesRealMember(chain, draft)) return;
			const tocParts = splitTocTranslationParts(draft.source, {
				allowDotless: draft.tocEntry,
			});
			const payloadSource = tocParts ? tocParts.title : draft.source;
			const masked = maskInlineTokens(payloadSource);
			const formatTranslated = tocParts
				? (translated: string) => reassembleTocTranslation(tocParts, translated)
				: undefined;
			// Pure punctuation / dot-leader / numeric fragments without protected
			// tokens have nothing for MT to translate and often yield empty replies.
			if (masked.tokens.length === 0 && !/\p{L}/u.test(masked.text)) {
				const passthrough = (
					formatTranslated ? formatTranslated(payloadSource) : draft.source
				).trim();
				if (passthrough) {
					job.slots[draftIndex] = { state: "ok", text: passthrough };
					return;
				}
			}
			let validateBase: ((text: string) => boolean) | undefined;
			if (draft.reflowMerge) {
				validateBase = reflowSentenceValidator(
					draft.reflowMerge.structure,
					draft,
				);
			} else {
				const ownerMember =
					chain.members[draft.spans[0]?.memberIndex ?? 0] ?? chain.members[0];
				if (ownerMember?.reflow) {
					validateBase = reflowSentenceValidator(ownerMember.reflow, draft);
				}
			}
			units.push({
				source: masked.text,
				tokens: masked.tokens,
				formatTranslated,
				validateReflow: validateBase
					? (text: string) =>
							validateBase(formatTranslated ? formatTranslated(text) : text)
					: undefined,
				job,
				draftIndex,
			});
		});
		if (job.slots.every((slot) => slot.state === "ok")) {
			readyJobs.push(job);
		}
	}
	const anchorOf = (unit: SentenceUnit) =>
		realMembersOf(unit.job.chain)[0] ?? unit.job.chain.members[0];
	const compareUnits = (a: SentenceUnit, b: SentenceUnit) =>
		anchorOf(a).pageIndex - anchorOf(b).pageIndex ||
		anchorOf(a).readingOrder - anchorOf(b).readingOrder;
	// Keep payloads intact so page priority cannot increase request count.
	// A batch can straddle late detected blocks and early-page IR backfills.
	const batches = buildTranslateBatches(units, batchChars)
		.map((batch) => ({
			batch,
			first: batch.reduce((first, unit) =>
				compareUnits(first, unit) <= 0 ? first : unit,
			),
		}))
		.sort((a, b) => compareUnits(a.first, b.first))
		.map(({ batch }) => batch);
	let nextBatch = 0;
	/** Consecutive transport failures; a success proves the endpoint is alive. */
	let transportFailures = 0;
	/** Set once the provider is deemed unreachable; short-circuits new requests. */
	let providerDown: string | null = null;

	const publish = () => {
		if (
			!firstResult &&
			items.some((i) => i.status === "done" && i.translated)
		) {
			firstResult = true;
			logger.info("pdf.translate.first-result", {
				duration_ms: Math.round(performance.now() - started),
			});
		}
		options.onUpdate(items.map((it) => ({ ...it })));
	};

	const translateText = async (
		text: string,
		pageIndex: number | undefined,
	): Promise<string> => {
		const parts: string[] = [];
		for (const chunk of splitTranslationChunks(text, batchChars)) {
			if (signal?.aborted) return "";
			// The provider was already unreachable; a further request would only
			// spend another timeout on the same dead endpoint.
			if (providerDown) throw new Error(providerDown);
			let translated: string;
			try {
				translated = await runTranslate(
					{
						text: chunk,
						context: {
							page: pageIndex != null ? pageIndex + 1 : undefined,
							surface: "pdf-layout-bulk",
						},
					},
					streamBatch ? { ...agentOpts, onDelta: () => {} } : agentOpts,
				);
			} catch (error) {
				const message = errorText(error);
				transportFailures = isTranslateTransportError(message)
					? transportFailures + 1
					: 0;
				if (transportFailures >= LAYOUT_TRANSLATE_PROVIDER_DOWN_FAILURES) {
					providerDown = message;
					logger.warn("pdf.translate.provider-down", {
						failures: transportFailures,
						error: message,
					});
				}
				throw error;
			}
			transportFailures = 0;
			if (!translated.trim()) throw new Error("Empty translation result");
			// The Host strips an Index-Translate echo before returning. A reply
			// that still contains the prompt is a failed block, not text to store.
			if (translationContainsIndexPromptEcho(translated)) {
				throw new Error(ERR_TRANSLATE_INDEX_PROMPT_ECHO);
			}
			parts.push(translated.trim());
		}
		return joinTranslatedDisplays(parts, targetLang);
	};

	const pageOf = (unit: SentenceUnit) => anchorOf(unit)?.pageIndex;
	const ownerFallbackTarget = (unit: SentenceUnit) => {
		const draft = unit.job.drafts[unit.draftIndex];
		if (!draft) return anchorOf(unit);
		const member = unit.job.chain.members[draft.spans[0]?.memberIndex ?? 0];
		return isContext(member) ? anchorOf(unit) : (member ?? anchorOf(unit));
	};
	const formatUnitText = (unit: SentenceUnit, text: string) =>
		unit.formatTranslated ? unit.formatTranslated(text) : text;

	// Only missing translations are content-recovery candidates. HTTP, network,
	// configuration and cancellation failures keep their existing handling.
	const isMissingTranslationResponse = (error: unknown) => {
		const message = errorText(error);
		return (
			message === "Empty translation result" ||
			message === "Unexpected Tencent Transmart translation response"
		);
	};
	const canRecoverProtectedResponse = (unit: SentenceUnit, error: unknown) =>
		!signal?.aborted &&
		isMissingTranslationResponse(error) &&
		unit.tokens.length > 0 &&
		/\p{L}/u.test(unit.source.replace(/⟦\d+⟧/gu, ""));

	/** Keep protected boundaries in source order and translate only their prose. */
	const translateProtectedSpans = async (
		unit: SentenceUnit,
		tokens: readonly MaskedToken[],
	): Promise<string> => {
		const protectedParts = unit.source.split(/(⟦\d+⟧)/u);
		const prose = protectedParts.flatMap((part, index) => {
			if (!part.trim() || /^⟦\d+⟧$/u.test(part) || !/\p{L}/u.test(part))
				return [];
			// Keep leading punctuation outside MT, which may echo the fragment.
			const leading = part.match(/^[\s.,;:!?。；，：！？)\]]*/u)?.[0] ?? "";
			return [{ index, leading, source: part.slice(leading.length) }];
		});
		for (const batch of buildTranslateBatches(prose, batchChars)) {
			if (signal?.aborted) return "";
			let segments: string[] | null = null;
			try {
				const result = await translateText(
					buildNumberedPayload(batch),
					pageOf(unit),
				);
				segments = parseNumberedTranslation(result, batch.length);
			} catch (error) {
				if (signal?.aborted) return "";
				if (
					batch.length === 1 ||
					(!isMissingTranslationResponse(error) &&
						!isIndexPromptEchoError(error))
				)
					throw error;
			}
			for (const [index, part] of batch.entries()) {
				if (signal?.aborted) return "";
				protectedParts[part.index] =
					part.leading +
					(segments?.[index] ??
						(await translateText(part.source, pageOf(unit))));
			}
		}
		const segmented = restoreInlineTokens(
			protectedParts.join(" ").replace(/\s+/gu, " ").trim(),
			tokens,
		);
		if (
			!segmented.missing &&
			!segmented.invalid &&
			(!unit.validateReflow || unit.validateReflow(segmented.text))
		) {
			if (unit.validateReflow) {
				const target = ownerFallbackTarget(unit);
				if (target && !isContext(target))
					target.reflowFallback = "protected-spans";
			}
			return formatUnitText(unit, segmented.text);
		}
		throw new Error(i18n.t("viewer:pdf.layoutTranslate.invalidTokens"));
	};

	/** Retry with protection intact; never publish a corrupted formula/link. */
	const finalizeSentence = async (
		unit: SentenceUnit,
		segment: string,
		tokens: readonly MaskedToken[],
	): Promise<string> => {
		const restored = restoreInlineTokens(segment.trim(), tokens);
		const validateReflow = unit.validateReflow;
		if (
			restored.missing === 0 &&
			!restored.invalid &&
			(!validateReflow || validateReflow(restored.text))
		)
			return formatUnitText(unit, restored.text);
		if (signal?.aborted) return "";
		// A structural failure may recur with the same token spelling. Change
		// the spelling immediately instead of repeating the same request.
		let retry = restored;
		if (!validateReflow) {
			try {
				retry = restoreInlineTokens(
					await translateText(unit.source, pageOf(unit)),
					tokens,
				);
			} catch (error) {
				if (!canRecoverProtectedResponse(unit, error)) throw error;
				return translateProtectedSpans(unit, tokens);
			}
		}
		if (
			retry.missing ||
			retry.invalid ||
			(validateReflow && !validateReflow(retry.text))
		) {
			if (validateReflow) {
				// Some MT engines interpret a numeric placeholder as a number (e.g.
				// "factor of ⟦4⟧" becomes "4 倍"). Retry with nonnumeric opaque words.
				const aliases = tokens.map((token, index) => ({
					token: token.placeholder,
					alias: `ZXQ${index.toString(26).replace(/[0-9a-p]/g, (c) => String.fromCharCode(65 + Number.parseInt(c, 26)))}QXZ`,
				}));
				let protectedSource = unit.source;
				for (const { token, alias } of aliases)
					protectedSource = protectedSource.replaceAll(token, alias);
				let alternate = "";
				try {
					alternate = await translateText(protectedSource, pageOf(unit));
				} catch (error) {
					if (!canRecoverProtectedResponse(unit, error)) throw error;
				}
				for (const { token, alias } of aliases)
					alternate = alternate.replace(new RegExp(alias, "gi"), token);
				const restoredAlternate = restoreInlineTokens(alternate, tokens);
				if (
					!restoredAlternate.missing &&
					!restoredAlternate.invalid &&
					validateReflow(restoredAlternate.text)
				)
					return formatUnitText(unit, restoredAlternate.text);
				return translateProtectedSpans(unit, tokens);
			}
			throw new Error(i18n.t("viewer:pdf.layoutTranslate.invalidTokens"));
		}
		return formatUnitText(unit, retry.text);
	};

	const failUnit = (unit: SentenceUnit, error?: unknown) => {
		if (signal?.aborted) return;
		const slot = unit.job.slots[unit.draftIndex];
		if (!slot || slot.state === "ok" || slot.state === "fallback") return;
		slot.state = "fail";
		slot.text = "";
		if (!error) return;
		const message = errorText(error);
		for (const member of realMembersOf(unit.job.chain)) {
			if (!member.error) member.error = message;
		}
	};

	const translateMergedReflowFallback = async (
		unit: SentenceUnit,
	): Promise<Map<number, string> | null> => {
		const draft = unit.job.drafts[unit.draftIndex];
		const meta = draft?.reflowMerge;
		if (!draft || !meta) return null;
		const slices = new Map<number, string>();
		for (let s = 0; s < meta.fallbackDrafts.length; s++) {
			if (signal?.aborted) return null;
			const info = meta.memberMeta[s];
			const fb = meta.fallbackDrafts[s];
			if (!info || !fb) return null;
			const member = unit.job.chain.members[info.memberIndex];
			if (!member || isContext(member)) continue;
			const masked = maskInlineTokens(fb.source);
			if (masked.tokens.length === 0 && !/\p{L}/u.test(masked.text)) {
				slices.set(info.memberIndex, fb.source.trim());
				continue;
			}
			const subUnit: SentenceUnit = {
				source: masked.text,
				tokens: masked.tokens,
				validateReflow: info.paragraph
					? reflowSentenceValidator(info.paragraph, fb)
					: undefined,
				job: unit.job,
				draftIndex: unit.draftIndex,
			};
			try {
				let raw: string | null;
				try {
					raw = await translateText(subUnit.source, member.pageIndex);
				} catch (error) {
					if (!canRecoverProtectedResponse(subUnit, error)) throw error;
					raw = null;
				}
				if (signal?.aborted) return null;
				const text =
					raw === null
						? await translateProtectedSpans(subUnit, subUnit.tokens)
						: await finalizeSentence(subUnit, raw, subUnit.tokens);
				if (!text.trim()) return null;
				slices.set(info.memberIndex, text.trim());
			} catch {
				return null;
			}
		}
		return slices.size > 0 ? slices : null;
	};

	const succeedUnit = async (unit: SentenceUnit, text: string) => {
		const slot = unit.job.slots[unit.draftIndex];
		if (!slot) return;
		const trimmed = text.trim();
		const draft = unit.job.drafts[unit.draftIndex];
		if (draft?.reflowMerge && !splitMergedReflowTranslation(draft, trimmed)) {
			const fallbackSlices = await translateMergedReflowFallback(unit);
			if (signal?.aborted) return;
			if (!fallbackSlices) {
				failUnit(unit, i18n.t("viewer:pdf.layoutTranslate.invalidTokens"));
				return;
			}
			slot.state = "fallback";
			slot.text = trimmed;
			slot.fallbackSlices = fallbackSlices;
			return;
		}
		slot.state = "ok";
		slot.text = trimmed;
	};

	const paintJob = (job: ChainJob) => {
		if (signal?.aborted) return;
		if (job.slots.some((slot) => slot.state === "pending")) {
			const progress =
				job.slots.filter((slot) => slot.state !== "pending").length /
				job.slots.length;
			for (const member of realMembersOf(job.chain)) member.progress = progress;
			return;
		}
		const failed = job.slots.some((slot) => slot.state === "fail");
		const hasFallback = job.slots.some((slot) => slot.state === "fallback");
		const painted = hasFallback
			? (() => {
					const expandedDrafts: LayoutSentenceDraft[] = [];
					const expandedTexts: string[] = [];
					job.drafts.forEach((draft, idx) => {
						const slot = job.slots[idx];
						if (
							slot?.state === "fallback" &&
							slot.fallbackSlices &&
							draft.reflowMerge
						) {
							draft.reflowMerge.fallbackDrafts.forEach((fb, s) => {
								const info = draft.reflowMerge?.memberMeta[s];
								const fbText = info
									? slot.fallbackSlices?.get(info.memberIndex)
									: undefined;
								if (!info || !fbText) return;
								expandedDrafts.push(fb);
								expandedTexts.push(fbText);
							});
							return;
						}
						expandedDrafts.push(draft);
						expandedTexts.push(slot?.text ?? "");
					});
					return paintSentenceTranslations(
						expandedDrafts,
						expandedTexts,
						job.chain.members.length,
						targetLang,
					);
				})()
			: paintSentenceTranslations(
					job.drafts,
					job.slots.map((slot) => slot.text),
					job.chain.members.length,
					targetLang,
				);
		job.chain.members.forEach((member, index) => {
			if (isContext(member)) return;
			const paint = painted[index];
			if (!failed && paint?.translated) {
				member.translated = paint.translated;
				member.sentences = paint.sentences;
				member.status = "done";
				member.terminologyRevision = TERMINOLOGY_REVISION;
				member.error = undefined;
				return;
			}
			member.sentences = undefined;
			member.translated = undefined;
			member.status = "error";
			member.error = member.error || "Sentence translation failed";
		});
	};

	const translateSentence = async (unit: SentenceUnit) => {
		let raw: string | null;
		try {
			raw = await translateText(unit.source, pageOf(unit));
		} catch (error) {
			if (!canRecoverProtectedResponse(unit, error)) throw error;
			raw = null;
		}
		if (signal?.aborted) return;
		const text =
			raw === null
				? await translateProtectedSpans(unit, unit.tokens)
				: await finalizeSentence(unit, raw, unit.tokens);
		if (signal?.aborted) return;
		if (text) await succeedUnit(unit, text);
		else failUnit(unit);
		paintJob(unit.job);
		publish();
	};

	const translateIndividually = async (batch: readonly SentenceUnit[]) => {
		for (const unit of batch) {
			if (signal?.aborted) return;
			try {
				await translateSentence(unit);
			} catch (error) {
				failUnit(unit, error);
				paintJob(unit.job);
				publish();
			}
		}
	};

	const translateSentenceBatch = async (batch: readonly SentenceUnit[]) => {
		const maskedUnits = batch.map((unit) => {
			return { unit, source: unit.source, tokens: unit.tokens };
		});
		let result: string;
		try {
			result = await translateText(
				buildNumberedPayload(maskedUnits),
				pageOf(batch[0] as SentenceUnit),
			);
		} catch (error) {
			if (
				!isIndexPromptEchoError(error) &&
				!batch.some((unit) => canRecoverProtectedResponse(unit, error))
			)
				throw error;
			await translateIndividually(batch);
			return;
		}
		if (signal?.aborted) return;
		const segments = parseNumberedTranslation(result, batch.length);
		if (!segments) {
			await translateIndividually(batch);
			return;
		}
		const retries: {
			unit: SentenceUnit;
			segment: string;
			tokens: MaskedToken[];
			forceRetranslate?: boolean;
		}[] = [];
		const checkResidue = INDEX_TRANSLATE_PROVIDERS.has(
			translateSettings.provider,
		);
		for (const [index, masked] of maskedUnits.entries()) {
			if (signal?.aborted) return;
			const segment = segments[index] ?? "";
			const restored = restoreInlineTokens(segment.trim(), masked.tokens);
			const validateReflow = masked.unit.validateReflow;
			if (
				restored.missing ||
				restored.invalid ||
				(validateReflow && !validateReflow(restored.text))
			) {
				retries.push({ ...masked, segment });
				continue;
			}
			if (
				checkResidue &&
				hasUntranslatedEnglishResidue(masked.source, segment, targetLang)
			) {
				retries.push({
					...masked,
					segment: restored.text,
					forceRetranslate: true,
				});
				continue;
			}
			await succeedUnit(
				masked.unit,
				formatUnitText(masked.unit, restored.text),
			);
			paintJob(masked.unit.job);
			publish();
		}
		// Publish every valid paragraph before starting potentially slow repairs.
		for (const masked of retries) {
			if (signal?.aborted) return;
			try {
				if (masked.forceRetranslate) {
					let retried: string;
					try {
						retried = await translateText(
							masked.unit.source,
							pageOf(masked.unit),
						);
					} catch {
						if (signal?.aborted) return;
						// Keep the intact batch segment if the optional retry fails.
						await succeedUnit(
							masked.unit,
							formatUnitText(masked.unit, masked.segment),
						);
						paintJob(masked.unit.job);
						publish();
						continue;
					}
					if (signal?.aborted) return;
					const retriedRestored = restoreInlineTokens(
						retried.trim(),
						masked.tokens,
					);
					const validateReflow = masked.unit.validateReflow;
					const useRetried =
						retriedRestored.missing === 0 &&
						!retriedRestored.invalid &&
						retriedRestored.text.trim().length > 0 &&
						(!validateReflow || validateReflow(retriedRestored.text));
					await succeedUnit(
						masked.unit,
						formatUnitText(
							masked.unit,
							useRetried ? retriedRestored.text : masked.segment,
						),
					);
					paintJob(masked.unit.job);
					publish();
					continue;
				}
				const text = await finalizeSentence(
					masked.unit,
					masked.segment,
					masked.tokens,
				);
				if (text) await succeedUnit(masked.unit, text);
				else failUnit(masked.unit);
			} catch (error) {
				failUnit(masked.unit, error);
			}
			// A slow protected-token retry in another paragraph must not hold
			// already valid results until the entire batch has settled.
			paintJob(masked.unit.job);
			publish();
		}
	};

	const jobsIn = (batch: readonly SentenceUnit[]): ChainJob[] => {
		const seen = new Set<ChainJob>();
		const out: ChainJob[] = [];
		for (const unit of batch) {
			if (seen.has(unit.job)) continue;
			seen.add(unit.job);
			out.push(unit.job);
		}
		return out;
	};

	const worker = async () => {
		while (true) {
			if (signal?.aborted) return;
			const b = nextBatch;
			nextBatch += 1;
			if (b >= batches.length) return;
			const batch = batches[b];
			if (!batch || batch.length === 0) continue;
			for (const unit of batch) {
				for (const member of realMembersOf(unit.job.chain)) {
					if (member.status !== "done") member.status = "running";
				}
			}
			publish();
			try {
				if (signal?.aborted) return;
				const only = batch[0];
				if (batch.length === 1 && only) await translateSentence(only);
				else await translateSentenceBatch(batch);
			} catch (error) {
				for (const unit of batch) failUnit(unit, error);
			}
			for (const job of jobsIn(batch)) paintJob(job);
			publish();
		}
	};

	if (readyJobs.length > 0) {
		for (const job of readyJobs) paintJob(job);
		publish();
	}

	const pool = Array.from(
		{ length: Math.min(concurrency, Math.max(1, batches.length)) },
		() => worker(),
	);
	await Promise.all(pool);

	if (signal?.aborted) {
		for (const it of items) {
			if (it.status === "pending" || it.status === "running") {
				it.status = "skipped";
			}
		}
		publish();
	}

	logger.info("pdf.translate.complete", {
		duration_ms: Math.round(performance.now() - started),
		cancelled: Boolean(signal?.aborted),
	});
	return items;
}
