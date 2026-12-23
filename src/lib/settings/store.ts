import { createStore } from "zustand/vanilla";
import {
	type AppSettings_Deserialize,
	type AppSettings_Serialize,
	commands,
	events,
} from "@/generated/bindings";
import { callCommand, fireCommand } from "@/lib/platform/ipc";
import { LEGACY_STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { isTauri } from "@/lib/platform/tauri";
import { listenEventSafe } from "@/lib/platform/tauri-events";
import {
	clampEditorLineHeight,
	clampMarkdownMaxWidth,
	clampUiScale,
	clampWikiEmbedFontSize,
	DECISION_PROVIDER_PRESETS,
	DEFAULT_DECISION_SETTINGS,
	DEFAULT_EMBEDDING_SETTINGS,
	DEFAULT_PAPER_READER_SETTINGS,
	DEFAULT_PDF_ASK_SETTINGS,
	DEFAULT_SETTINGS,
	SMART_HIGHLIGHT_CONCURRENCY_CHOICES,
	SMART_HIGHLIGHT_QUESTION_LIMIT_CHOICES,
	SMART_HIGHLIGHT_TIMEOUT_MAX_SECS,
	SMART_HIGHLIGHT_TIMEOUT_MIN_SECS,
	snapUiScale,
} from "@/lib/settings/defaults";
import {
	DEFAULT_EASY_SCHOLAR_RANKS,
	normalizeEasyScholarRanks,
} from "@/lib/settings/easy-scholar-ranks";
import { normalizeFontFamilyValue } from "@/lib/settings/fonts";
import { isHighlightPaletteId } from "@/lib/settings/highlight-palette";
import { HOST_SETTINGS } from "@/lib/settings/host-defaults";
import {
	isPaperTreeLabelMode,
	isPaperTreeSortMode,
} from "@/lib/settings/paper-tree-modes";
import {
	DEFAULT_LAYOUT_SETTINGS,
	DEFAULT_MINERU_LANGUAGE,
	isLayoutBackend,
	isLayoutProviderId,
	isMineruLanguage,
	isParserBackend,
	type LayoutSettings,
	MAX_REMOTE_LAYOUT_CONCURRENCY,
} from "@/lib/settings/pdf-layout";
import { migrateBilingualViews } from "@/lib/settings/pdf-view-mode-storage";
import { normalizeShortcutOverrides } from "@/lib/settings/shortcut-bindings";
import { isKnownUiTheme } from "@/lib/settings/theme";
import {
	DEFAULT_TRANSLATE_SETTINGS,
	normalizeTranslateConcurrency,
} from "@/lib/settings/translate-defaults";
import type {
	TranslateSettings,
	TranslateTargetLang,
} from "@/lib/settings/translate-providers";
import {
	isCommercialTranslateProvider,
	isTranslateProviderId,
} from "@/lib/settings/translate-providers";
import { stripUnknownTranslatePlaceholders } from "@/lib/settings/translate-template";
import {
	type AlphaXivSettings,
	type AppSettings,
	DEFAULT_LIBRARY_COLUMNS,
	type DecisionSettings,
	type EmbeddingSettings,
	type EmbeddingSource,
	isConfigReminderId,
	isDecisionProviderId,
	isPaperNoteMode,
	isPdfCommentDisplay,
	isPdfScrollStrategy,
	isPdfSpreadMode,
	isPdfTranslateTabMode,
	LIBRARY_COLUMN_KEYS,
	type LibraryColumnKey,
	type LibraryColumnPref,
	type PaperReaderSettings,
	type PdfAskSettings,
} from "@/lib/settings/types";

/** Legacy browser key — only used once to migrate into Host `settings.json`. */
const LEGACY_SETTINGS_KEY = LEGACY_STORAGE_KEYS.settings;

/**
 * Host wire snapshot → frontend domain type.
 *
 * The generated bindings keep plain strings / nullable numbers where the
 * frontend refines unions (`theme`, `locale`, modes) and non-null numbers.
 * `normalizePartial` re-validates every field and falls back to defaults, so
 * this boundary cast mirrors the `JSON.parse` ingest in
 * {@link readLegacyLocalStorage}.
 */
type SettingsWire = AppSettings_Serialize | AppSettings_Deserialize;

function fromSettingsWire(raw: SettingsWire): AppSettings {
	return raw as AppSettings;
}

function createInitialSettings(): AppSettings {
	return {
		...DEFAULT_SETTINGS,
		shortcutOverrides: {},
		institutionProxyCookies: {},
		libraryColumns: DEFAULT_LIBRARY_COLUMNS.map((c) => ({ ...c })),
		translate: { ...DEFAULT_TRANSLATE_SETTINGS },
		layout: { ...DEFAULT_SETTINGS.layout, providerConfigs: {} },
		pdfAsk: { ...DEFAULT_PDF_ASK_SETTINGS },
		paperReader: { ...DEFAULT_PAPER_READER_SETTINGS },
		embedding: { ...DEFAULT_EMBEDDING_SETTINGS },
		dismissedReminders: [],
		decision: { ...DEFAULT_DECISION_SETTINGS },
		alphaxiv: { ...DEFAULT_SETTINGS.alphaxiv },
	};
}

/** Single in-memory settings store (source of truth between Host round-trips). */
export const settingsStore = createStore<AppSettings>(() =>
	createInitialSettings(),
);

let loaded = false;
let loadPromise: Promise<AppSettings> | null = null;

function cloneSettings(s: AppSettings): AppSettings {
	return {
		...s,
		shortcutOverrides: normalizeShortcutOverrides(s.shortcutOverrides),
		institutionProxyCookies: { ...s.institutionProxyCookies },
		libraryColumns: s.libraryColumns.map((c) => ({ ...c })),
		easyScholarRanks: [...s.easyScholarRanks],
		pdfAsk: { ...s.pdfAsk },
		paperReader: { ...s.paperReader },
		embedding: { ...s.embedding },
		translate: { ...s.translate },
		layout: { ...s.layout, providerConfigs: { ...s.layout.providerConfigs } },
		dismissedReminders: [...s.dismissedReminders],
		decision: { ...s.decision },
		alphaxiv: { ...s.alphaxiv },
	};
}

function commitSettings(s: AppSettings): AppSettings {
	const prev = settingsStore.getState();
	const cloned = cloneSettings(s);
	// Preserve top-level field references when content is unchanged so
	// Zustand selectors on untouched domains do not re-render.
	let changed = false;
	const merged = { ...prev };
	const sink = merged as Record<string, unknown>;
	for (const key of Object.keys(cloned) as (keyof AppSettings)[]) {
		const before = prev[key];
		const after = cloned[key];
		const differs =
			after !== null && typeof after === "object"
				? JSON.stringify(before) !== JSON.stringify(after)
				: before !== after;
		if (differs) {
			sink[key] = after;
			changed = true;
		}
	}
	if (!changed) return prev;
	settingsStore.setState(merged, true);
	return settingsStore.getState();
}

/** Read the current in-memory settings snapshot directly from the store. */
export function getSettings(): AppSettings {
	return settingsStore.getState();
}

/**
 * Synchronous cloned read of the in-memory settings store.
 * Call {@link ensureSettingsLoaded} at boot so this reflects the file on disk.
 */
export function loadSettings(): AppSettings {
	return cloneSettings(settingsStore.getState());
}

/**
 * Kept as a boot-time hook for callers that previously initialized the mirror
 * store; `settingsStore` is now the single source of truth directly.
 */
export function initSettingsStore(): void {
	// No-op: `settingsStore` is already the single in-memory source of truth.
}

/**
 * Load settings from Host XDG config (`settings.json`).
 * One-shot: migrates legacy `localStorage` when the file does not exist yet.
 */
export async function ensureSettingsLoaded(): Promise<AppSettings> {
	if (loaded) return loadSettings();
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		try {
			if (isTauri()) {
				const res = await callCommand(() => commands.settingsGet(), {
					fallback: "settings_get failed",
				});
				let next = normalizeSettings(fromSettingsWire(res.settings));

				if (!res.existed) {
					const legacy = readLegacyLocalStorage();
					if (legacy) {
						next = normalizeSettings(legacy);
						next = await queueSave(
							next,
							normalizeSettings(fromSettingsWire(res.settings)),
						);
					}
				}
				// Drop dual-source: file is authoritative after first load.
				clearLegacyLocalStorage();
				applyExternalSettings(next);
			} else {
				// Browser-only dev: no XDG file; keep in-memory defaults
				// (optional one-shot hydrate from legacy key for web preview).
				const legacy = readLegacyLocalStorage();
				if (legacy) commitSettings(normalizeSettings(legacy));
			}
		} catch (e) {
			console.warn("[settings] load failed, using defaults", e);
			commitSettings({ ...DEFAULT_SETTINGS });
		} finally {
			loaded = true;
		}
		return loadSettings();
	})();
	return loadPromise;
}

function resolveLocalePreference(pref: AppSettings["locale"]): "en" | "zh-CN" {
	if (pref === "en" || pref === "zh-CN") return pref;
	const nav =
		typeof navigator !== "undefined" && navigator.language
			? navigator.language
			: "en";
	return nav.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function syncHostLocaleIfChanged(
	previousLocale: AppSettings["locale"],
	nextLocale: AppSettings["locale"],
): void {
	if (!isTauri() || nextLocale === previousLocale) return;
	const resolved = resolveLocalePreference(nextLocale);
	void fireCommand(() => commands.setLocale(resolved), "setLocale");
}

/**
 * Update store and persist to Host `settings.json` (Tauri).
 * Fire-and-forget on the write path so UI stays snappy; errors are logged.
 */
export function saveSettings(settings: AppSettings): void {
	const previous = settingsStore.getState();
	const next = normalizeSettings(settings);
	commitSettings(next);
	if (!isTauri()) return;
	syncHostLocaleIfChanged(previous.locale, next.locale);
	void queueSave(next, previous).catch((e) => {
		console.warn("[settings] save failed", e);
	});
}

/** Merge a partial update into the current settings and persist. */
export function patchSettings(patch: Partial<AppSettings>): void {
	saveSettings({ ...settingsStore.getState(), ...patch });
}

// Each edit owns only its top-level fields. Incoming Host revisions replace
// the baseline and pending changes are projected back over it in local order.
let saveQueue: Promise<unknown> = Promise.resolve();
const pending = new Set<Partial<AppSettings>>();
let committed = settingsStore.getState();

function queueSave(
	settings: AppSettings,
	previous: AppSettings,
): Promise<AppSettings> {
	const fields = (Object.keys(settings) as (keyof AppSettings)[]).filter(
		(key) =>
			key !== "revision" &&
			JSON.stringify(settings[key]) !== JSON.stringify(previous[key]),
	);
	const patch = Object.fromEntries(fields.map((key) => [key, settings[key]]));
	pending.add(patch);
	const run = saveQueue.then(async () => {
		try {
			const result = await callCommand(
				() =>
					commands.settingsSet(
						{ ...settings, revision: previous.revision ?? 0 },
						fields,
					),
				{ fallback: "settings_set failed" },
			);
			pending.delete(patch);
			applyExternalSettings(fromSettingsWire(result));
			return loadSettings();
		} catch (error) {
			pending.delete(patch);
			applyExternalSettings(committed);
			throw error;
		}
	});
	saveQueue = run.catch(() => undefined);
	return run;
}

type SettingsListener = (settings: AppSettings) => void;

/** Subscribe to local saves and cross-window settings. Returns unsubscribe. */
export function subscribeSettings(listener: SettingsListener): () => void {
	return settingsStore.subscribe((state) => {
		try {
			listener(cloneSettings(state));
		} catch (e) {
			console.warn("[settings] listener failed", e);
		}
	});
}

/** Apply a settings snapshot broadcast by the Host (`settings:changed`). */
export function applyExternalSettings(raw: AppSettings): void {
	if ((raw.revision ?? 0) >= (committed.revision ?? 0))
		committed = normalizeSettings(raw);
	commitSettings(Object.assign({}, committed, ...pending));
}

let syncDisposer: (() => void) | null = null;

/**
 * Start listening for cross-window `settings:changed` broadcasts (Tauri only).
 * Called at boot; keeps this window's cache + subscribers fresh when the
 * settings window (or another main window) persists changes.
 *
 * Returns a disposer for the singleton listener. If subscribing fails
 * transiently, the cached disposer resets so a later call can retry.
 */
export function initSettingsSync(): () => void {
	if (!isTauri()) return () => undefined;
	if (!syncDisposer) {
		const disposer = listenEventSafe(events.settingsChanged, (payload) => {
			applyExternalSettings(fromSettingsWire(payload));
		});
		syncDisposer = disposer;
		void disposer.ready.catch((e) => {
			if (syncDisposer === disposer) syncDisposer = null;
			console.warn("[settings] sync listener failed", e);
		});
	}
	const active = syncDisposer;
	return () => {
		if (syncDisposer === active) {
			syncDisposer = null;
			active();
		}
	};
}

/** Awaitable save (settings UI / tests). */
export async function saveSettingsAsync(
	settings: AppSettings,
	{ rollbackOnError = false } = {},
): Promise<AppSettings> {
	const previous = settingsStore.getState();
	const next = normalizeSettings(settings);
	commitSettings(next);
	if (!isTauri()) return loadSettings();
	syncHostLocaleIfChanged(previous.locale, next.locale);

	try {
		return await queueSave(next, previous);
	} catch (error) {
		if (rollbackOnError && !pending.size) {
			await callCommand(() => commands.settingsGet())
				.then((result) =>
					applyExternalSettings(fromSettingsWire(result.settings)),
				)
				.catch(() => undefined);
			syncHostLocaleIfChanged(next.locale, settingsStore.getState().locale);
		}
		throw error;
	}
}

function readLegacyLocalStorage(): AppSettings | null {
	try {
		if (typeof localStorage === "undefined") return null;
		const raw = localStorage.getItem(LEGACY_SETTINGS_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<AppSettings> & {
			agentBaseUrl?: string;
			agentApiKey?: string;
			agentModel?: string;
			agentYolo?: boolean;
			downloadFulltextToLocal?: boolean;
			downloadFulltextWhenNoRemotePreview?: boolean;
		};
		return normalizePartial(parsed);
	} catch {
		return null;
	}
}

function clearLegacyLocalStorage(): void {
	try {
		if (typeof localStorage === "undefined") return;
		localStorage.removeItem(LEGACY_SETTINGS_KEY);
	} catch {
		// ignore
	}
}

function normalizeInstitutionProxyCookies(
	raw: unknown,
): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
	for (const [key, value] of Object.entries(raw)) {
		if (typeof value !== "string") continue;
		const normalizedKey = key.trim().replace(/\/+$/, "");
		const normalizedValue = value.trim();
		if (normalizedKey && normalizedValue) {
			out[normalizedKey] = normalizedValue;
		}
	}
	return out;
}

function normalizeAlphaXiv(raw: unknown): AlphaXivSettings {
	const empty: AlphaXivSettings = {
		apiKey: "",
		username: "",
		email: "",
		realName: "",
	};
	if (!raw || typeof raw !== "object") return empty;
	const record = raw as Record<string, unknown>;
	const text = (key: string) =>
		typeof record[key] === "string" ? record[key].trim() : "";
	const apiKey = text("apiKey");
	if (!apiKey) return empty;
	return {
		apiKey,
		username: text("username"),
		email: text("email"),
		realName: text("realName"),
	};
}

function normalizeSettings(raw: AppSettings): AppSettings {
	return normalizePartial(raw);
}

function normalizePartial(
	parsed: Partial<AppSettings> & {
		agentBaseUrl?: string;
		agentApiKey?: string;
		agentModel?: string;
		agentYolo?: boolean;
		downloadFulltextToLocal?: boolean;
		downloadFulltextWhenNoRemotePreview?: boolean;
		/** @deprecated pre-#242 single editor font preset */
		editorFontFamily?: string;
	},
): AppSettings {
	const {
		agentBaseUrl: _u,
		agentApiKey: _k,
		agentModel: _m,
		agentYolo: _y,
		downloadFulltextToLocal: _d1,
		downloadFulltextWhenNoRemotePreview: _d2,
		editorFontFamily: legacyEditorFontFamily,
		...rest
	} = parsed;
	const merged = { ...DEFAULT_SETTINGS, ...rest };
	merged.shortcutOverrides = normalizeShortcutOverrides(
		parsed.shortcutOverrides,
	);
	if (
		parsed.agentYolo !== undefined &&
		rest.agentPermissionMode === undefined
	) {
		merged.agentPermissionMode = parsed.agentYolo ? "auto" : "restricted";
	}
	if (typeof parsed.easyScholarKey !== "string") {
		merged.easyScholarKey = DEFAULT_SETTINGS.easyScholarKey;
	} else {
		merged.easyScholarKey = parsed.easyScholarKey.trim();
	}
	merged.easyScholarRanks = Array.isArray(parsed.easyScholarRanks)
		? normalizeEasyScholarRanks(parsed.easyScholarRanks)
		: [...DEFAULT_EASY_SCHOLAR_RANKS];
	if (typeof parsed.zhihuAccessSecret !== "string") {
		merged.zhihuAccessSecret = DEFAULT_SETTINGS.zhihuAccessSecret;
	} else {
		merged.zhihuAccessSecret = parsed.zhihuAccessSecret.trim();
	}
	if (typeof parsed.networkProxyEnabled !== "boolean") {
		merged.networkProxyEnabled = DEFAULT_SETTINGS.networkProxyEnabled;
	}
	if (
		typeof parsed.networkProxyUrl !== "string" ||
		!parsed.networkProxyUrl.trim()
	) {
		merged.networkProxyUrl = DEFAULT_SETTINGS.networkProxyUrl;
	} else {
		merged.networkProxyUrl = parsed.networkProxyUrl.trim();
	}
	merged.alphaxiv = normalizeAlphaXiv(parsed.alphaxiv);
	merged.institutionProxyCookies = normalizeInstitutionProxyCookies(
		parsed.institutionProxyCookies,
	);
	if (typeof parsed.openreviewCookie !== "string") {
		merged.openreviewCookie = DEFAULT_SETTINGS.openreviewCookie;
	} else {
		merged.openreviewCookie = parsed.openreviewCookie.trim();
	}
	if (
		typeof parsed.openreviewCookieExpiresAt !== "number" ||
		!Number.isFinite(parsed.openreviewCookieExpiresAt) ||
		parsed.openreviewCookieExpiresAt < 0
	) {
		merged.openreviewCookieExpiresAt =
			DEFAULT_SETTINGS.openreviewCookieExpiresAt;
	}
	if (!isPaperTreeLabelMode(merged.paperTreeLabelMode)) {
		merged.paperTreeLabelMode = DEFAULT_SETTINGS.paperTreeLabelMode;
	}
	if (!isPaperTreeSortMode(merged.paperTreeSortMode)) {
		merged.paperTreeSortMode = DEFAULT_SETTINGS.paperTreeSortMode;
	}
	if (!isPaperNoteMode(merged.paperNoteMode)) {
		merged.paperNoteMode = DEFAULT_SETTINGS.paperNoteMode;
	}
	if (typeof parsed.autoOpenPaperNotes !== "boolean") {
		merged.autoOpenPaperNotes = DEFAULT_SETTINGS.autoOpenPaperNotes;
	}
	if (typeof parsed.autoIngest !== "boolean") {
		merged.autoIngest = DEFAULT_SETTINGS.autoIngest;
	}
	if (typeof parsed.replaceCurrentTabOnOpenPaper !== "boolean") {
		merged.replaceCurrentTabOnOpenPaper =
			DEFAULT_SETTINGS.replaceCurrentTabOnOpenPaper;
	}
	if (
		merged.autoUpdateInternalLinks !== "ask" &&
		merged.autoUpdateInternalLinks !== "always"
	) {
		merged.autoUpdateInternalLinks = DEFAULT_SETTINGS.autoUpdateInternalLinks;
	}
	if (typeof parsed.terminalApp !== "string") {
		merged.terminalApp = DEFAULT_SETTINGS.terminalApp;
	} else {
		merged.terminalApp = parsed.terminalApp.trim().toLowerCase();
	}
	if (!isPdfScrollStrategy(merged.pdfScrollStrategy)) {
		merged.pdfScrollStrategy = DEFAULT_SETTINGS.pdfScrollStrategy;
	}
	if (typeof parsed.pdfVimKeys !== "boolean") {
		merged.pdfVimKeys = DEFAULT_SETTINGS.pdfVimKeys;
	}
	if (typeof parsed.vimMode !== "boolean") {
		merged.vimMode = DEFAULT_SETTINGS.vimMode;
	}
	if (typeof parsed.hintModeEnabled !== "boolean") {
		merged.hintModeEnabled = DEFAULT_SETTINGS.hintModeEnabled;
	}
	if (typeof parsed.soundEnabled !== "boolean") {
		merged.soundEnabled = DEFAULT_SETTINGS.soundEnabled;
	}
	if (typeof parsed.systemNotificationsEnabled !== "boolean") {
		merged.systemNotificationsEnabled =
			DEFAULT_SETTINGS.systemNotificationsEnabled;
	}
	if (!isPdfSpreadMode(merged.pdfSpreadMode)) {
		merged.pdfSpreadMode = DEFAULT_SETTINGS.pdfSpreadMode;
	}
	if (!isPdfTranslateTabMode(merged.pdfTranslateTab)) {
		merged.pdfTranslateTab = DEFAULT_SETTINGS.pdfTranslateTab;
	}
	if (typeof parsed.pdfSentenceHover !== "boolean") {
		merged.pdfSentenceHover = DEFAULT_SETTINGS.pdfSentenceHover;
	}
	if (!isPdfCommentDisplay(merged.pdfCommentDisplay)) {
		merged.pdfCommentDisplay = DEFAULT_SETTINGS.pdfCommentDisplay;
	}
	if (!isHighlightPaletteId(merged.pdfHighlightPalette)) {
		merged.pdfHighlightPalette = DEFAULT_SETTINGS.pdfHighlightPalette;
	}
	merged.libraryColumns = normalizeLibraryColumns(merged.libraryColumns);
	if (typeof parsed.autoPaperReader !== "boolean") {
		merged.autoPaperReader = DEFAULT_SETTINGS.autoPaperReader;
	}
	if (typeof parsed.agentPersonalPrompt !== "string") {
		merged.agentPersonalPrompt = DEFAULT_SETTINGS.agentPersonalPrompt;
	} else {
		// Cap extreme values from hand-edited storage; UI does not enforce a hard max.
		merged.agentPersonalPrompt = parsed.agentPersonalPrompt.slice(0, 8000);
	}
	if (typeof parsed.connectorEnabled !== "boolean") {
		merged.connectorEnabled = DEFAULT_SETTINGS.connectorEnabled;
	}
	if (typeof parsed.mcpEnabled !== "boolean") {
		merged.mcpEnabled = DEFAULT_SETTINGS.mcpEnabled;
	}
	if (
		!Number.isInteger(merged.mcpPort) ||
		merged.mcpPort < 1 ||
		merged.mcpPort > 65535
	) {
		merged.mcpPort = DEFAULT_SETTINGS.mcpPort;
	}
	if (typeof merged.mcpTunnelId !== "string") {
		merged.mcpTunnelId = DEFAULT_SETTINGS.mcpTunnelId;
	}
	if (typeof merged.mcpTunnelApiKey !== "string") {
		merged.mcpTunnelApiKey = DEFAULT_SETTINGS.mcpTunnelApiKey;
	}
	if (typeof parsed.telemetryEnabled !== "boolean") {
		merged.telemetryEnabled = DEFAULT_SETTINGS.telemetryEnabled;
	}
	if (typeof parsed.plazaEnabled !== "boolean") {
		merged.plazaEnabled = DEFAULT_SETTINGS.plazaEnabled;
	}
	if (!Array.isArray(parsed.plazaHiddenSources)) {
		merged.plazaHiddenSources = DEFAULT_SETTINGS.plazaHiddenSources;
	} else {
		merged.plazaHiddenSources = [
			...new Set(
				parsed.plazaHiddenSources.filter(
					(id): id is string => typeof id === "string",
				),
			),
		];
	}
	if (typeof parsed.onboardingDone !== "boolean") {
		merged.onboardingDone = DEFAULT_SETTINGS.onboardingDone;
	}
	if (typeof parsed.featureTourDone !== "boolean") {
		merged.featureTourDone = DEFAULT_SETTINGS.featureTourDone;
	}
	if (!Array.isArray(parsed.dismissedReminders)) {
		merged.dismissedReminders = DEFAULT_SETTINGS.dismissedReminders;
	} else {
		merged.dismissedReminders = [
			...new Set(parsed.dismissedReminders.filter(isConfigReminderId)),
		];
	}
	if (
		!Number.isInteger(merged.batchImportConcurrency) ||
		merged.batchImportConcurrency < 1 ||
		merged.batchImportConcurrency > 10
	) {
		merged.batchImportConcurrency = DEFAULT_SETTINGS.batchImportConcurrency;
	}
	if (
		merged.theme !== "system" &&
		merged.theme !== "light" &&
		merged.theme !== "dark"
	) {
		merged.theme = DEFAULT_SETTINGS.theme;
	}
	if (!isKnownUiTheme(merged.uiTheme)) {
		merged.uiTheme = DEFAULT_SETTINGS.uiTheme;
	}
	if (!Number.isFinite(merged.uiScale)) {
		// Migrate the old per-icon-size setting (12–22 px, default 14) to a global
		// scale ratio. 14 px was 100%; snap to the closest preset.
		const oldIconSize = (parsed as { toolbarIconSize?: unknown })
			.toolbarIconSize;
		if (Number.isFinite(oldIconSize)) {
			merged.uiScale = snapUiScale(Number(oldIconSize) / 14);
		} else {
			merged.uiScale = DEFAULT_SETTINGS.uiScale;
		}
	} else {
		merged.uiScale = clampUiScale(merged.uiScale);
	}
	if (
		merged.locale !== "system" &&
		merged.locale !== "en" &&
		merged.locale !== "zh-CN"
	) {
		merged.locale = DEFAULT_SETTINGS.locale;
	}
	merged.interfaceFontFamily = normalizeFontFamilyValue(
		merged.interfaceFontFamily,
	);
	merged.textFontFamily = normalizeFontFamilyValue(merged.textFontFamily);
	merged.monoFontFamily = normalizeFontFamilyValue(merged.monoFontFamily);
	// Migrate short-lived editorFontFamily preset → textFontFamily when the
	// newer field was never set in storage.
	if (
		!parsed.textFontFamily &&
		typeof legacyEditorFontFamily === "string" &&
		legacyEditorFontFamily.trim() &&
		legacyEditorFontFamily !== "default"
	) {
		merged.textFontFamily = normalizeFontFamilyValue(legacyEditorFontFamily);
	}
	merged.editorLineHeight = clampEditorLineHeight(merged.editorLineHeight);
	merged.wikiEmbedFontSize = clampWikiEmbedFontSize(merged.wikiEmbedFontSize);
	merged.markdownMaxWidth = clampMarkdownMaxWidth(merged.markdownMaxWidth);
	if (
		merged.agentPermissionMode !== "restricted" &&
		merged.agentPermissionMode !== "ask" &&
		merged.agentPermissionMode !== "auto"
	) {
		merged.agentPermissionMode = DEFAULT_SETTINGS.agentPermissionMode;
	}
	if (
		merged.aiResponseLanguage !== "auto" &&
		merged.aiResponseLanguage !== "en" &&
		merged.aiResponseLanguage !== "zh-CN"
	) {
		merged.aiResponseLanguage = DEFAULT_SETTINGS.aiResponseLanguage;
	}
	merged.pdfAsk = normalizeAgentSeatSettings(
		(parsed as { pdfAsk?: Partial<PdfAskSettings> }).pdfAsk,
		DEFAULT_PDF_ASK_SETTINGS,
	);
	merged.paperReader = normalizeAgentSeatSettings(
		(parsed as { paperReader?: Partial<PaperReaderSettings> }).paperReader,
		DEFAULT_PAPER_READER_SETTINGS,
	);
	merged.embedding = normalizeEmbeddingSettings(
		(parsed as { embedding?: Partial<EmbeddingSettings> }).embedding,
	);
	merged.translate = normalizeTranslateSettings(parsed.translate);
	merged.layout = normalizeLayoutSettings(parsed.layout);
	// Legacy key `jev` → `decision` (pre-provider-selection storage).
	merged.decision = normalizeDecisionSettings(
		(parsed as { decision?: Partial<DecisionSettings> }).decision ??
			(parsed as { jev?: Partial<DecisionSettings> }).jev,
	);
	return merged;
}

function normalizeDecisionSettings(raw: unknown): DecisionSettings {
	const base = { ...DEFAULT_DECISION_SETTINGS };
	if (!raw || typeof raw !== "object") return base;
	const partial = raw as Partial<DecisionSettings>;
	if (isDecisionProviderId(partial.provider)) {
		base.provider = partial.provider;
	}
	if (typeof partial.apiKey === "string") {
		base.apiKey = partial.apiKey.trim();
	}
	if (typeof partial.smartHighlight === "boolean") {
		base.smartHighlight = partial.smartHighlight;
	}
	if (
		typeof partial.smartHighlightConcurrency === "number" &&
		(SMART_HIGHLIGHT_CONCURRENCY_CHOICES as readonly number[]).includes(
			partial.smartHighlightConcurrency,
		)
	) {
		base.smartHighlightConcurrency = partial.smartHighlightConcurrency;
	}
	if (
		typeof partial.smartHighlightQuestionLimit === "number" &&
		(SMART_HIGHLIGHT_QUESTION_LIMIT_CHOICES as readonly number[]).includes(
			partial.smartHighlightQuestionLimit,
		)
	) {
		base.smartHighlightQuestionLimit = partial.smartHighlightQuestionLimit;
	}
	if (
		typeof partial.smartHighlightTimeoutSecs === "number" &&
		Number.isFinite(partial.smartHighlightTimeoutSecs)
	) {
		base.smartHighlightTimeoutSecs = Math.min(
			SMART_HIGHLIGHT_TIMEOUT_MAX_SECS,
			Math.max(
				SMART_HIGHLIGHT_TIMEOUT_MIN_SECS,
				Math.round(partial.smartHighlightTimeoutSecs),
			),
		);
	}
	const preset = DECISION_PROVIDER_PRESETS[base.provider];
	const baseUrl =
		typeof partial.baseUrl === "string"
			? partial.baseUrl.trim().replace(/\/+$/, "")
			: "";
	base.baseUrl = baseUrl || preset.baseUrl;
	const model = typeof partial.model === "string" ? partial.model.trim() : "";
	base.model = model || preset.model;
	return base;
}

function isTranslateTargetLang(v: unknown): v is TranslateTargetLang {
	return v === "ui" || v === "en" || v === "zh-CN";
}

/**
 * Reconcile stored column prefs against the canonical set:
 * drop unknown/duplicate keys, append missing columns with their default visibility, and keep
 * `title` visible so rows stay identifiable.
 *
 * Migration: if the saved order matches the old canonical layout (before the
 * standalone publication column was added), adopt the new canonical order so
 * publication lands right after the date. Custom user orders are preserved.
 * The `year` column key was renamed to `date`; it keeps its saved position.
 */
function normalizeLibraryColumns(raw: unknown): LibraryColumnPref[] {
	const known = new Set<string>(LIBRARY_COLUMN_KEYS);
	const seen = new Set<LibraryColumnKey>();
	const saved: LibraryColumnPref[] = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const rawKey = (item as { key?: unknown }).key;
			if (typeof rawKey !== "string") continue;
			const key = rawKey === "year" ? "date" : rawKey;
			const isCustomProp = key.startsWith("prop:");
			if (!known.has(key) && !isCustomProp) continue;
			const k = key as LibraryColumnKey;
			if (seen.has(k)) continue;
			seen.add(k);
			const visible = (item as { visible?: unknown }).visible;
			const width = (item as { widthRem?: unknown }).widthRem;
			const dateFormat = (item as { dateFormat?: unknown }).dateFormat;
			const showText = (item as { showText?: unknown }).showText;
			saved.push({
				key: k,
				visible: typeof visible === "boolean" ? visible : true,
				...(typeof width === "number" && Number.isFinite(width) && width > 0
					? { widthRem: Math.min(120, Math.max(5, width)) }
					: {}),
				...(k === "date" && dateFormat === "year"
					? { dateFormat: "year" as const }
					: {}),
				...(k === "progress" && showText === true ? { showText: true } : {}),
			});
		}
	}

	const oldCanonicalKeys: LibraryColumnKey[] = [
		"title",
		"authors",
		"date",
		"tags",
		"id",
	];
	const matchesOldLayout =
		saved.length >= oldCanonicalKeys.length &&
		oldCanonicalKeys.every((k, i) => saved[i]?.key === k);

	const out: LibraryColumnPref[] = [];
	if (matchesOldLayout) {
		for (const fallback of DEFAULT_LIBRARY_COLUMNS) {
			const pref = saved.find((c) => c.key === fallback.key);
			out.push(pref ?? { ...fallback });
		}
		for (const pref of saved) {
			if (
				pref.key.startsWith("prop:") &&
				!out.some((c) => c.key === pref.key)
			) {
				out.push(pref);
			}
		}
	} else {
		out.push(...saved);
		for (const fallback of DEFAULT_LIBRARY_COLUMNS) {
			if (!seen.has(fallback.key)) out.push({ ...fallback });
		}
	}

	for (const c of out) {
		if (c.key === "title") c.visible = true;
	}
	const progressIndex = out.findIndex((c) => c.key === "progress");
	if (progressIndex > 0) {
		const [progress] = out.splice(progressIndex, 1);
		out.unshift(progress);
	}
	return out;
}

function normalizeAgentSeatSettings<
	T extends { agentId: string; modelId: string },
>(raw: Partial<T> | undefined, base: T): T {
	const seat = { ...base };
	if (!raw || typeof raw !== "object") return seat;
	if (typeof raw.agentId === "string") {
		seat.agentId = raw.agentId.trim();
	}
	if (typeof raw.modelId === "string") {
		seat.modelId = raw.modelId.trim();
	}
	return seat;
}

function normalizeEmbeddingSettings(
	raw: Partial<EmbeddingSettings> | undefined,
): EmbeddingSettings {
	const base = { ...DEFAULT_EMBEDDING_SETTINGS };
	if (!raw || typeof raw !== "object") return base;
	// No trailing-slash strip here: normalize runs on every keystroke save,
	// which would eat the "/" while typing e.g. ".../v1". The Host and the
	// settings UI onBlur already trim trailing slashes.
	if (typeof raw.baseUrl === "string") base.baseUrl = raw.baseUrl.trim();
	if (typeof raw.apiKey === "string") base.apiKey = raw.apiKey.trim();
	if (typeof raw.model === "string") base.model = raw.model.trim();
	// Wire `source` is a plain string (empty on a fresh install); narrow it here.
	base.source = resolveEmbeddingSource(
		(raw as { source?: unknown }).source,
		base,
	);
	return base;
}

/** Browser/dev counterpart of Rust `resolve_embedding_source`. */
function resolveEmbeddingSource(
	rawSource: unknown,
	_fields: Pick<EmbeddingSettings, "baseUrl" | "apiKey" | "model">,
): EmbeddingSource {
	const explicit =
		typeof rawSource === "string" ? rawSource.trim().toLowerCase() : "";
	if (explicit === "builtin" || explicit === "custom") return explicit;
	// Browser/dev cannot know whether a Host key was compiled in. Keep inferred
	// values on the BYOK side; keyed desktop builds send an explicit source.
	return "custom";
}

function normalizeTranslateSettings(
	raw: Partial<TranslateSettings> | undefined,
): TranslateSettings {
	const base: TranslateSettings = {
		...DEFAULT_TRANSLATE_SETTINGS,
		providerConfigs: {},
	};
	if (!raw || typeof raw !== "object") return base;
	if (raw.provider && isTranslateProviderId(raw.provider)) {
		base.provider = raw.provider;
	}
	if (raw.targetLang && isTranslateTargetLang(raw.targetLang)) {
		base.targetLang = raw.targetLang;
	}
	const dictionaryMode = raw.dictionary?.mode;
	if (
		dictionaryMode === "auto" ||
		dictionaryMode === "offline-first" ||
		dictionaryMode === "off"
	) {
		base.dictionary = { mode: dictionaryMode };
	}
	if (raw.sourceLang === "auto") {
		base.sourceLang = "auto";
	}
	base.providerConfigs = normalizeTranslateProviderConfigs(
		(raw as { providerConfigs?: unknown }).providerConfigs,
	);
	base.keepOriginalInPdfTranslation =
		raw.keepOriginalInPdfTranslation === true && !migrateBilingualViews();
	if (
		typeof raw.pdfTranslationBackground === "string" &&
		/^#[0-9a-f]{6}$/i.test(raw.pdfTranslationBackground)
	) {
		base.pdfTranslationBackground = raw.pdfTranslationBackground.toUpperCase();
	}
	if (typeof raw.autoTranslateSelection === "boolean") {
		base.autoTranslateSelection = raw.autoTranslateSelection;
	}
	if (typeof raw.agentId === "string") {
		base.agentId = raw.agentId.trim();
	}
	if (typeof raw.modelId === "string") {
		base.modelId = raw.modelId.trim();
	}
	if (typeof raw.customPrompt === "string") {
		base.customPrompt = normalizeTranslateTemplate(raw.customPrompt);
	}
	if (typeof raw.customSystem === "string") {
		base.customSystem = normalizeTranslateTemplate(raw.customSystem);
	}
	if (typeof raw.customUser === "string") {
		base.customUser = normalizeTranslateTemplate(raw.customUser);
	}
	if (typeof raw.cacheReflowIr === "boolean") {
		base.cacheReflowIr = raw.cacheReflowIr;
	}
	if (typeof raw.cacheReflowFinal === "boolean") {
		base.cacheReflowFinal = raw.cacheReflowFinal;
	}
	if (typeof raw.autoTranslateImport === "boolean") {
		base.autoTranslateImport = raw.autoTranslateImport;
	}
	if (
		typeof raw.autoTranslateImportConcurrency === "number" &&
		Number.isInteger(raw.autoTranslateImportConcurrency) &&
		raw.autoTranslateImportConcurrency >= 1 &&
		raw.autoTranslateImportConcurrency <= HOST_SETTINGS.maxImportConcurrency
	) {
		base.autoTranslateImportConcurrency = raw.autoTranslateImportConcurrency;
	}
	if (typeof raw.alwaysShowTranslateCard === "boolean") {
		base.alwaysShowTranslateCard = raw.alwaysShowTranslateCard;
	}
	return base;
}

/** Cap a template and drop placeholders other than the three known ones. */
function normalizeTranslateTemplate(value: string): string {
	return stripUnknownTranslatePlaceholders(value).slice(
		0,
		HOST_SETTINGS.maxTemplateChars,
	);
}

function normalizeTranslateProviderConfigs(
	raw: unknown,
): TranslateSettings["providerConfigs"] {
	const out: TranslateSettings["providerConfigs"] = {};
	if (!raw || typeof raw !== "object") return out;
	for (const [id, value] of Object.entries(raw)) {
		if (!isCommercialTranslateProvider(id)) continue;
		if (!value || typeof value !== "object") continue;
		const cfg = value as {
			apiKey?: unknown;
			baseUrl?: unknown;
			model?: unknown;
			extraRequestBody?: unknown;
			concurrency?: unknown;
		};
		out[id] = {
			apiKey: typeof cfg.apiKey === "string" ? cfg.apiKey.trim() : "",
			// No trailing-slash strip here: this runs on every keystroke save,
			// which would eat the "/" while typing e.g. ".../v1". Host and the
			// settings UI onBlur already trim trailing slashes.
			baseUrl: typeof cfg.baseUrl === "string" ? cfg.baseUrl.trim() : "",
			model: typeof cfg.model === "string" ? cfg.model.trim() : "",
			extraRequestBody:
				typeof cfg.extraRequestBody === "string"
					? cfg.extraRequestBody.trim()
					: "",
			concurrency: normalizeTranslateConcurrency(cfg.concurrency),
		};
	}
	return out;
}

function normalizeLayoutSettings(
	raw: Partial<LayoutSettings> | undefined,
): LayoutSettings {
	const base: LayoutSettings = {
		...DEFAULT_LAYOUT_SETTINGS,
		providerConfigs: {},
	};
	if (!raw || typeof raw !== "object") return base;
	if (isLayoutBackend(raw.backend)) {
		base.backend = raw.backend;
	}
	if (isParserBackend(raw.parserBackend)) {
		base.parserBackend = raw.parserBackend;
	}
	if (
		typeof raw.remoteConcurrency === "number" &&
		Number.isInteger(raw.remoteConcurrency) &&
		raw.remoteConcurrency >= 1 &&
		raw.remoteConcurrency <= MAX_REMOTE_LAYOUT_CONCURRENCY
	) {
		base.remoteConcurrency = raw.remoteConcurrency;
	}
	if (typeof raw.autoFailover === "boolean") {
		base.autoFailover = raw.autoFailover;
	}
	if (typeof raw.bodyAutoFailover === "boolean") {
		base.bodyAutoFailover = raw.bodyAutoFailover;
	}
	base.providerConfigs = normalizeLayoutProviderConfigs(
		(raw as { providerConfigs?: unknown }).providerConfigs,
	);
	return base;
}

function normalizeLayoutProviderConfigs(
	raw: unknown,
): LayoutSettings["providerConfigs"] {
	const out: LayoutSettings["providerConfigs"] = {};
	if (!raw || typeof raw !== "object") return out;
	for (const [id, value] of Object.entries(raw)) {
		if (!isLayoutProviderId(id)) continue;
		if (!value || typeof value !== "object") continue;
		const cfg = value as {
			apiKey?: unknown;
			baseUrl?: unknown;
			model?: unknown;
			prompt?: unknown;
			language?: unknown;
			isOcr?: unknown;
			selfHosted?: unknown;
		};
		const language =
			typeof cfg.language === "string" ? cfg.language.trim() : "";
		out[id] = {
			apiKey: typeof cfg.apiKey === "string" ? cfg.apiKey.trim() : "",
			baseUrl: typeof cfg.baseUrl === "string" ? cfg.baseUrl.trim() : "",
			model: typeof cfg.model === "string" ? cfg.model.trim() : "",
			prompt: typeof cfg.prompt === "string" ? cfg.prompt.trim() : "",
			language: isMineruLanguage(language) ? language : DEFAULT_MINERU_LANGUAGE,
			isOcr: cfg.isOcr === true,
			selfHosted: cfg.selfHosted === true,
		};
	}
	return out;
}
