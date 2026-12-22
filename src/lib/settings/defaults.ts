import { DEFAULT_EASY_SCHOLAR_RANKS } from "@/lib/settings/easy-scholar-ranks";
import { DEFAULT_HIGHLIGHT_PALETTE_ID } from "@/lib/settings/highlight-palette";
import { DEFAULT_LAYOUT_SETTINGS } from "@/lib/settings/pdf-layout";
import { DEFAULT_UI_THEME } from "@/lib/settings/theme";
import { DEFAULT_TRANSLATE_SETTINGS } from "@/lib/settings/translate-defaults";
import type {
	AppSettings,
	DecisionProviderId,
	DecisionSettings,
	EmbeddingSettings,
	PaperReaderSettings,
	PdfAskSettings,
} from "@/lib/settings/types";
import { DEFAULT_LIBRARY_COLUMNS } from "@/lib/settings/types";

export const DEFAULT_PDF_ASK_SETTINGS: PdfAskSettings = {
	agentId: "",
	modelId: "",
};

export const DEFAULT_PAPER_READER_SETTINGS: PaperReaderSettings = {
	agentId: "",
	modelId: "",
};

export const DEFAULT_EMBEDDING_SETTINGS: EmbeddingSettings = {
	source: "custom",
	baseUrl: "",
	apiKey: "",
	model: "",
};

/** Default System One endpoint (TypeSafe jEV). */
export const DEFAULT_DECISION_BASE_URL = "https://api.typesafe.ai/v1/systemone";
export const DEFAULT_DECISION_MODEL = "jev-latest";

export const SMART_HIGHLIGHT_CONCURRENCY_CHOICES = [1, 2, 4, 16] as const;
export const SMART_HIGHLIGHT_QUESTION_LIMIT_CHOICES = [8, 16, 32, 64] as const;
export const SMART_HIGHLIGHT_TIMEOUT_MIN_SECS = 30;
export const SMART_HIGHLIGHT_TIMEOUT_MAX_SECS = 600;

export const DEFAULT_DECISION_SETTINGS: DecisionSettings = {
	provider: "jev",
	apiKey: "",
	baseUrl: DEFAULT_DECISION_BASE_URL,
	model: DEFAULT_DECISION_MODEL,
	smartHighlight: false,
	smartHighlightConcurrency: 16,
	smartHighlightQuestionLimit: 64,
	smartHighlightTimeoutSecs: 120,
};

/** Default System Duo (vLLM-SR) System One endpoint + model. */
export const DEFAULT_VLLM_SR_BASE_URL = "https://app.vllm-sr.ai/v1/systemone";
export const DEFAULT_VLLM_SR_MODEL = "vllm-sr/d3-ultra";

/** Default OpenAI Decisions endpoint + model. */
export const DEFAULT_OPENAI_DECISIONS_BASE_URL =
	"https://api.openai.com/v1/decisions";
export const DEFAULT_OPENAI_DECISIONS_MODEL = "gpt-6-luna";

/**
 * Per-provider defaults applied when the user switches the decision provider.
 * Clef still needs a user-supplied Cloudflare Worker URL (account id). System
 * Duo (`vllm-sr`) and OpenAI Decisions fill their public endpoints directly.
 */
export const DECISION_PROVIDER_PRESETS: Record<
	DecisionProviderId,
	{ baseUrl: string; model: string; keyUrl: string; consoleUrl: string }
> = {
	jev: {
		baseUrl: DEFAULT_DECISION_BASE_URL,
		model: DEFAULT_DECISION_MODEL,
		keyUrl: "https://console.typesafe.ai/keys",
		consoleUrl: "",
	},
	"vllm-sr": {
		baseUrl: DEFAULT_VLLM_SR_BASE_URL,
		model: DEFAULT_VLLM_SR_MODEL,
		keyUrl: "https://app.vllm-sr.ai",
		consoleUrl: "https://app.vllm-sr.ai/docs",
	},
	clef: {
		baseUrl: "",
		model: "clef",
		keyUrl: "https://dash.cloudflare.com/profile/api-tokens",
		consoleUrl: "",
	},
	openai: {
		baseUrl: DEFAULT_OPENAI_DECISIONS_BASE_URL,
		model: DEFAULT_OPENAI_DECISIONS_MODEL,
		keyUrl: "https://platform.openai.com/api-keys",
		consoleUrl: "https://platform.openai.com/playground/decisions",
	},
	custom: {
		baseUrl: "",
		model: "",
		keyUrl: "",
		consoleUrl: "",
	},
};

/** Official Translator Runtime endpoint (hardcoded; not user-configurable). */
export const DEFAULT_TRANSLATOR_BASE_URL =
	"https://translation-server.agentero.app";
export const DEFAULT_NETWORK_PROXY_URL = "http://127.0.0.1:7890";

export const DEFAULT_UI_SCALE = 1;
const UI_SCALE_MIN = 0.5;
const UI_SCALE_MAX = 2;
export const UI_SCALE_PRESETS = [
	UI_SCALE_MIN,
	0.8,
	0.9,
	DEFAULT_UI_SCALE,
	1.25,
	1.5,
	UI_SCALE_MAX,
] as const;

/** Markdown editor line-height slider bounds (unitless). */
export const EDITOR_LINE_HEIGHT_MIN = 1.4;
export const EDITOR_LINE_HEIGHT_MAX = 2.0;
export const EDITOR_LINE_HEIGHT_STEP = 0.1;
export const DEFAULT_EDITOR_LINE_HEIGHT = 1.6;

/** Wiki-embed body font, px before UI scale. Matches the old `text-sm` (13px). */
export const WIKI_EMBED_FONT_SIZE_MIN = 12;
export const WIKI_EMBED_FONT_SIZE_MAX = 20;
export const DEFAULT_WIKI_EMBED_FONT_SIZE = 13;

/** Clamp wiki-embed body size onto the settings slider (integer px). */
export function clampWikiEmbedFontSize(value: number): number {
	if (!Number.isFinite(value)) return DEFAULT_WIKI_EMBED_FONT_SIZE;
	const rounded = Math.round(value);
	return Math.min(
		WIKI_EMBED_FONT_SIZE_MAX,
		Math.max(WIKI_EMBED_FONT_SIZE_MIN, rounded),
	);
}

/**
 * Markdown column width presets (CSS px). `0` is full pane width and the
 * default. Values outside the list fall back to full width.
 */
export const MARKDOWN_MAX_WIDTH_PRESETS = [640, 720, 800, 960, 1120] as const;
export const DEFAULT_MARKDOWN_MAX_WIDTH = 0;

/** Keep only full width or a listed preset. */
export function clampMarkdownMaxWidth(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return DEFAULT_MARKDOWN_MAX_WIDTH;
	const rounded = Math.round(value);
	return (MARKDOWN_MAX_WIDTH_PRESETS as readonly number[]).includes(rounded)
		? rounded
		: DEFAULT_MARKDOWN_MAX_WIDTH;
}

/** Clamp and snap line-height to the supported slider range (0.1 steps). */
export function clampEditorLineHeight(value: number): number {
	if (!Number.isFinite(value)) return DEFAULT_EDITOR_LINE_HEIGHT;
	const clamped = Math.min(
		EDITOR_LINE_HEIGHT_MAX,
		Math.max(EDITOR_LINE_HEIGHT_MIN, value),
	);
	return Math.round(clamped * 10) / 10;
}

export const DEFAULT_SETTINGS: AppSettings = {
	shortcutOverrides: {},
	easyScholarKey: "",
	easyScholarRanks: [...DEFAULT_EASY_SCHOLAR_RANKS],
	zhihuAccessSecret: "",
	institutionProxyPrefix: "",
	institutionProxyCookie: "",
	institutionProxyCookies: {},
	institutionProxyType: "auto",
	openreviewCookie: "",
	openreviewCookieExpiresAt: 0,
	alphaxiv: {
		apiKey: "",
		username: "",
		email: "",
		realName: "",
	},
	networkProxyEnabled: false,
	networkProxyUrl: DEFAULT_NETWORK_PROXY_URL,
	paperTreeLabelMode: "title-author",
	paperTreeSortMode: "folder",
	autoUpdateInternalLinks: "ask",
	terminalApp: "",
	pdfScrollStrategy: "vertical",
	pdfVimKeys: true,
	vimMode: false,
	hintModeEnabled: true,
	soundEnabled: true,
	systemNotificationsEnabled: false,
	pdfSpreadMode: "none",
	pdfTranslateTab: "hover",
	pdfSentenceHover: true,
	pdfCommentDisplay: "rail",
	pdfHighlightPalette: DEFAULT_HIGHLIGHT_PALETTE_ID,
	paperNoteMode: "standard",
	autoOpenPaperNotes: false,
	autoIngest: true,
	replaceCurrentTabOnOpenPaper: false,
	libraryColumns: DEFAULT_LIBRARY_COLUMNS.map((c) => ({ ...c })),
	connectorEnabled: false,
	connectorPort: 23119,
	mcpEnabled: false,
	mcpPort: 8765,
	mcpExposePaperText: false,
	mcpAllowWrite: false,
	mcpAllowOnline: false,
	mcpTunnelId: "",
	mcpTunnelApiKey: "",
	zoteroSyncDir: "",
	batchImportConcurrency: 5,
	telemetryEnabled: true,
	plazaEnabled: true,
	plazaHiddenSources: [],
	onboardingDone: false,
	featureTourDone: false,
	theme: "system",
	uiTheme: DEFAULT_UI_THEME,
	locale: "system",
	editorFontSize: 14,
	interfaceFontFamily: "",
	textFontFamily: "",
	monoFontFamily: "",
	editorLineHeight: DEFAULT_EDITOR_LINE_HEIGHT,
	uiScale: DEFAULT_UI_SCALE,
	showEditorToolbar: true,
	wikiEmbedFontSize: DEFAULT_WIKI_EMBED_FONT_SIZE,
	markdownMaxWidth: DEFAULT_MARKDOWN_MAX_WIDTH,
	agentPermissionMode: "restricted",
	autoPaperReader: false,
	aiResponseLanguage: "auto",
	agentPersonalPrompt: "",
	pdfAsk: { ...DEFAULT_PDF_ASK_SETTINGS },
	paperReader: { ...DEFAULT_PAPER_READER_SETTINGS },
	embedding: { ...DEFAULT_EMBEDDING_SETTINGS },
	translate: { ...DEFAULT_TRANSLATE_SETTINGS },
	layout: { ...DEFAULT_LAYOUT_SETTINGS, providerConfigs: {} },
	dismissedReminders: [],
	decision: { ...DEFAULT_DECISION_SETTINGS },
};

/** CARSI publisher SSO entries offered in the institution-access panel. */
export type CarsiPublisherPreset = {
	id: string;
	prefix: string;
	host: string;
};

export const CARSI_PUBLISHER_PRESETS = [
	{
		id: "carsiAcm",
		prefix: "https://dl.acm.org/action/ssostart",
		host: "dl.acm.org",
	},
	{
		id: "carsiIeee",
		prefix:
			"https://ieeexplore.ieee.org/servlet/wayf.jsp?url=https%3A%2F%2Fieeexplore.ieee.org%2FXplore%2Fhome.jsp",
		host: "ieeexplore.ieee.org",
	},
	{
		id: "carsiSpringer",
		prefix:
			"https://wayf.springernature.com/?redirect_uri=https%3A%2F%2Flink.springer.com%2F",
		host: "link.springer.com",
	},
	{
		id: "carsiElsevier",
		prefix: "https://www.sciencedirect.com/user/institution/login",
		host: "www.sciencedirect.com",
	},
] as const satisfies readonly CarsiPublisherPreset[];

export function clampUiScale(value: number): number {
	if (!Number.isFinite(value)) return DEFAULT_UI_SCALE;
	const bounded = Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, value));
	return Math.round(bounded * 100) / 100;
}

/** Snap a legacy toolbar scale to the closest preset. */
export function snapUiScale(value: number): number {
	if (!Number.isFinite(value)) return DEFAULT_SETTINGS.uiScale;
	let closest: number = UI_SCALE_PRESETS[0];
	let best = Infinity;
	for (const preset of UI_SCALE_PRESETS) {
		const d = Math.abs(preset - value);
		if (d < best) {
			best = d;
			closest = preset;
		}
	}
	return closest;
}
