import type { EasyScholarRankId } from "@/lib/settings/easy-scholar-ranks";
import type { HighlightPaletteId } from "@/lib/settings/highlight-palette";
import type {
	PaperTreeLabelMode,
	PaperTreeSortMode,
} from "@/lib/settings/paper-tree-modes";
import type { LayoutSettings } from "@/lib/settings/pdf-layout";
import type { ShortcutOverrides } from "@/lib/settings/shortcut-bindings";
import type {
	CommercialTranslateProviderId,
	TranslateProviderConfig,
	TranslateProviderId,
	TranslateSettings,
	TranslateTargetLang,
} from "@/lib/settings/translate-providers";

export type {
	LayoutBackend,
	LayoutProviderConfig,
	LayoutProviderId,
	LayoutSettings,
} from "@/lib/settings/pdf-layout";
export type {
	CommercialTranslateProviderId,
	PaperTreeLabelMode,
	PaperTreeSortMode,
	TranslateProviderConfig,
	TranslateProviderId,
	TranslateSettings,
	TranslateTargetLang,
};

export type ThemePreference = "system" | "light" | "dark";

export type LocalePreference = "system" | "en" | "zh-CN";

/** Builtin sortable / customizable columns in the papers Library table. */
export type BuiltinLibraryColumnKey =
	| "title"
	| "authors"
	| "date"
	| "addedAt"
	| "publication"
	| "tags"
	| "id"
	| "citations"
	| "progress"
	| "remark";

/** Sortable / customizable columns in the papers Library table, including custom properties. */
export type LibraryColumnKey = BuiltinLibraryColumnKey | `prop:${string}`;

/** Display format for the publication date column (`full` is the default). */
export type LibraryDateFormat = "full" | "year";

/** Per-column display preference: order comes from array position. */
export type LibraryColumnPref = {
	key: LibraryColumnKey;
	visible: boolean;
	/** User-resized width in rem; omitted columns remain adaptive. */
	widthRem?: number;
	/** Date column display format (`date` only; omitted = `"full"`). */
	dateFormat?: LibraryDateFormat;
	/** Progress column only: show the reading-state label beside the icon. */
	showText?: boolean;
};

/** Canonical column order (also the source of truth for reconciliation). */
export const LIBRARY_COLUMN_KEYS: LibraryColumnKey[] = [
	"progress",
	"title",
	"authors",
	"date",
	"publication",
	"tags",
	"id",
	"citations",
	"addedAt",
	"remark",
];

/** Keep the existing layout; users can enable the added-date or remark column. */
export const DEFAULT_LIBRARY_COLUMNS: LibraryColumnPref[] =
	LIBRARY_COLUMN_KEYS.map((key) => ({
		key,
		visible: key !== "addedAt" && key !== "remark",
	}));

/**
 * How Agentero responds to agent permission escalations.
 * - `restricted`: decline requests (Codex uses workspace-write).
 * - `ask`: forward each request to the user for an explicit decision.
 * - `auto`: auto-approve every request (YOLO; Codex uses danger-full-access).
 */
export type AgentPermissionMode = "restricted" | "ask" | "auto";

/**
 * Language every agent response (and notes written to files) should use.
 * Independent from the UI `locale`. `auto` injects no directive (agent decides).
 */
export type AiResponseLanguage = "auto" | "en" | "zh-CN";

/** How a verified external local rename may repair resolved internal links. */
export type AutoUpdateInternalLinks = "ask" | "always";

export const AUTO_UPDATE_INTERNAL_LINKS: AutoUpdateInternalLinks[] = [
	"ask",
	"always",
];

/** PDF navigation mode; paginated keeps the vertical coordinate system. */
export type PdfScrollStrategy = "vertical" | "horizontal" | "paginated";

export const PDF_SCROLL_STRATEGIES: readonly PdfScrollStrategy[] = [
	"vertical",
	"horizontal",
	"paginated",
] as const;

export function isPdfScrollStrategy(v: unknown): v is PdfScrollStrategy {
	return (
		typeof v === "string" &&
		(PDF_SCROLL_STRATEGIES as readonly string[]).includes(v)
	);
}

/**
 * PDF page layout (EmbedPDF spread mode): one page per row (`none`), or
 * two-page spreads paired from page 1 (`odd`) / after a standalone cover
 * (`even`).
 */
export type PdfSpreadMode = "none" | "odd" | "even";

/**
 * In-page 「翻译页面」 tab. `hover` shows it while the pointer is on the page,
 * `always` keeps it up, `hidden` leaves translation to the toolbar / shortcut.
 */
export type PdfTranslateTabMode = "hover" | "always" | "hidden";

export const PDF_TRANSLATE_TAB_MODES: readonly PdfTranslateTabMode[] = [
	"hover",
	"always",
	"hidden",
] as const;

export function isPdfTranslateTabMode(v: unknown): v is PdfTranslateTabMode {
	return (
		typeof v === "string" &&
		(PDF_TRANSLATE_TAB_MODES as readonly string[]).includes(v)
	);
}

/**
 * Where PDF annotation notes show. `rail` stacks comment cards beside the
 * page; `gutter` drops the cards and gives each note a small pin instead, which
 * previews the note on hover and edits it in place.
 */
export type PdfCommentDisplay = "rail" | "gutter";

export const PDF_COMMENT_DISPLAY_MODES: readonly PdfCommentDisplay[] = [
	"rail",
	"gutter",
] as const;

export function isPdfCommentDisplay(v: unknown): v is PdfCommentDisplay {
	return (
		typeof v === "string" &&
		(PDF_COMMENT_DISPLAY_MODES as readonly string[]).includes(v)
	);
}

export const PDF_SPREAD_MODES: readonly PdfSpreadMode[] = [
	"none",
	"odd",
	"even",
] as const;

export function isPdfSpreadMode(v: unknown): v is PdfSpreadMode {
	return (
		typeof v === "string" && (PDF_SPREAD_MODES as readonly string[]).includes(v)
	);
}

/**
 * How NOTES.md is initialized when a paper is imported.
 * - `standard`: built-in structured skeleton
 * - `title-only`: title heading only
 * - `blank`: empty file
 * - `custom`: copy the vault template `.agentero/templates/NOTES.md`
 */
export type PaperNoteMode = "standard" | "title-only" | "blank" | "custom";

export const PAPER_NOTE_MODES: readonly PaperNoteMode[] = [
	"standard",
	"title-only",
	"blank",
	"custom",
] as const;

export function isPaperNoteMode(v: unknown): v is PaperNoteMode {
	return (
		typeof v === "string" && (PAPER_NOTE_MODES as readonly string[]).includes(v)
	);
}

/** AlphaXiv API key (masked across IPC) and the profile from the last check. */
export type AlphaXivSettings = {
	apiKey: string;
	username: string;
	email: string;
	realName: string;
};

export type AppSettings = {
	revision?: number;
	/** Null disables a command; absent ids use their default shortcut. */
	shortcutOverrides: ShortcutOverrides;
	// General
	/** EasyScholar key for journal ranking and impact-factor lookups. */
	easyScholarKey: string;
	/** EasyScholar rank systems shown in the Library/Paper Info (empty = none). */
	easyScholarRanks: EasyScholarRankId[];
	/** 知乎开放平台 Access Secret（内置「知乎」Agent 的直答 / 检索凭证）。 */
	zhihuAccessSecret: string;
	/** EZProxy/WebVPN prefix for paywalled PDF fallback ("" disables). */
	institutionProxyPrefix: string;
	/** Session cookie for institution proxy requests. */
	institutionProxyCookie: string;
	/**
	 * Per-gateway / per-mode saved institution proxy cookies (masked across IPC).
	 * Keys are `"carsi"` or the normalized gateway prefix.
	 */
	institutionProxyCookies: Record<string, string>;
	/** Connection kind: "auto" | "ezproxy" | "wengine" | "subdomain" | "carsi". */
	institutionProxyType: string;
	/**
	 * Host-captured OpenReview verification cookie (masked across IPC). The
	 * download layer attaches it to OpenReview PDF requests.
	 */
	openreviewCookie: string;
	/** Unix seconds when the OpenReview credential expires (0 = unknown). */
	openreviewCookieExpiresAt: number;
	/**
	 * AlphaXiv API key. The key is masked across IPC. A plaintext key in a
	 * generic settings save is ignored; the Host stores one only after
	 * `GET /folders/v3`. Profile fields stay empty because API keys cannot
	 * read `GET /users/v3`.
	 */
	alphaxiv: AlphaXivSettings;
	/** Process-wide HTTP(S)/SOCKS proxy for Host requests and Agent traffic. */
	networkProxyEnabled: boolean;
	networkProxyUrl: string;
	/**
	 * How paper folders are labeled in the file tree (display-only).
	 * Default: title · author.
	 */
	paperTreeLabelMode: PaperTreeLabelMode;
	/**
	 * How siblings under each folder are ordered in the file tree (display-only).
	 * Default: display name A–Z (matches paperTreeLabelMode labels).
	 */
	paperTreeSortMode: PaperTreeSortMode;
	/** Default `ask`: external local renames are previewed before Markdown writes. */
	autoUpdateInternalLinks: AutoUpdateInternalLinks;
	/**
	 * Preferred terminal for "Open in Terminal". Empty = system default.
	 * Unknown or uninstalled ids fall back at launch time.
	 */
	terminalApp: string;
	/**
	 * PDF reader navigation: vertical/horizontal continuous scrolling or
	 * one page at a time (`paginated`).
	 */
	pdfScrollStrategy: PdfScrollStrategy;
	/** Enable Vim-style single-key navigation on the PDF reading surface. */
	pdfVimKeys: boolean;
	/**
	 * Master switch for Vim-style single-key navigation: `j/k/h/l` in the
	 * file tree, dropdown lists and the PDF reader. Off keeps plain typing.
	 */
	vimMode: boolean;
	/** Enable the ephemeral F-key global element hint overlay. */
	hintModeEnabled: boolean;
	/** Subtle in-app sound cues for agent attention / turn done / failure. */
	soundEnabled: boolean;
	/**
	 * OS notifications when background work (jobs, agent turns, updates)
	 * finishes while the window is unfocused. Off by default: enabling it is
	 * what grants the OS permission.
	 */
	systemNotificationsEnabled: boolean;
	/**
	 * PDF reader page layout: `none` (default) = one page per row, `odd`/`even`
	 * = two-page spreads (paired from page 1 / after a standalone cover).
	 */
	pdfSpreadMode: PdfSpreadMode;
	/**
	 * In-page translate tab: `hover` (default) | `always` | `hidden`.
	 * Hidden keeps the toolbar, command palette, and shortcut.
	 */
	pdfTranslateTab: PdfTranslateTabMode;
	/**
	 * Sentence wash while the pointer is over body text, and whole-sentence
	 * selection on double-click. Off clears the wash and selects one word.
	 * Default on. The writing preview does not paint a sentence wash.
	 */
	pdfSentenceHover: boolean;
	/**
	 * PDF annotation notes: beside the page (`rail`, default) or as a small pin
	 * per note that previews on hover (`gutter`).
	 */
	pdfCommentDisplay: PdfCommentDisplay;
	/**
	 * PDF highlight palette group: `default` | `zotero` | `accessible` |
	 * `extended`. Existing highlights keep their saved hex color.
	 */
	pdfHighlightPalette: HighlightPaletteId;
	/**
	 * How NOTES.md is initialized on paper import. `custom` copies the vault
	 * template `.agentero/templates/NOTES.md`. Default: built-in skeleton.
	 */
	paperNoteMode: PaperNoteMode;
	/**
	 * Open a paper's NOTES.md in the reading split whenever a paper is opened.
	 * Default **on**; off opens only the PDF/HTML body — NOTES is still one
	 * `⌘\` / "Open notes" away.
	 */
	autoOpenPaperNotes: boolean;
	/**
	 * Adopt bare folders created under `papers/` that hold settled PDFs into
	 * the library in place (rename to the canonical id, NOTES shell, metadata
	 * recognition). Default **on**.
	 */
	autoIngest: boolean;
	/**
	 * When opening a new paper, close the active tab instead of adding another one.
	 * Default **off**; turn on for a single-paper-at-a-time workflow.
	 */
	replaceCurrentTabOnOpenPaper: boolean;
	/**
	 * Papers Library table columns: order (array position) + visibility.
	 * Reconciled against {@link LIBRARY_COLUMN_KEYS}; `title` is always visible.
	 */
	libraryColumns: LibraryColumnPref[];
	/**
	 * Host local HTTP server compatible with the official Zotero Connector
	 * (loopback :23119). Default **off**; mutually exclusive with Zotero desktop.
	 */
	connectorEnabled: boolean;
	connectorPort: number;
	/**
	 * Host loopback Streamable HTTP MCP server (`http://127.0.0.1:{port}/mcp`).
	 * Default **off**. Local vault only.
	 */
	mcpEnabled: boolean;
	mcpPort: number;
	/** Opt-in: expose paper full text via MCP paper_text_get. */
	mcpExposePaperText: boolean;
	mcpAllowWrite: boolean;
	mcpAllowOnline: boolean;
	/**
	 * OpenAI Secure MCP Tunnel id (`tunnel_` + 32 hex). Empty = not configured.
	 */
	mcpTunnelId: string;
	/**
	 * OpenAI control-plane Runtime API key. Masked on read like other keys.
	 */
	mcpTunnelApiKey: string;
	/**
	 * Zotero data directory (contains `zotero.sqlite` + `storage/`) used by
	 * bidirectional sync. Empty = auto-detect `~/Zotero` or pick in the dialog.
	 */
	zoteroSyncDir: string;
	/**
	 * Max concurrent identifier imports in a single magic-wand batch.
	 * Clamped to 1–10; higher values download more papers in parallel but
	 * increase rate-limit risk.
	 */
	batchImportConcurrency: number;
	/**
	 * Anonymous product analytics (app version + device info) via PostHog.
	 * Default **on**; takes effect from the next launch.
	 */
	telemetryEnabled: boolean;
	/**
	 * Plaza discovery sources (Cool Papers, feeds, arXiv Daily) in the sidebar.
	 * Default **on**. Off hides the node and does not mount Plaza panels.
	 */
	plazaEnabled: boolean;
	/**
	 * Plaza source ids hidden from the sidebar tree (e.g. `"cool-papers"`).
	 * Right-click the Plaza parent row to toggle sources. Empty = show all.
	 */
	plazaHiddenSources: string[];
	/**
	 * First-run setup wizard completed (welcome → theme → agent →
	 * translate/layout → create vault / Zotero import). `false` shows the
	 * onboarding overlay on the main window for fresh installs.
	 */
	onboardingDone: boolean;
	/**
	 * Post-vault feature tour (driver.js highlight walkthrough) completed or
	 * skipped. `false` starts the tour the first time a vault is open.
	 */
	featureTourDone: boolean;
	// Appearance
	theme: ThemePreference;
	/**
	 * Bundled tweakcn color theme name; `"default"` keeps the built-in look.
	 * See src/lib/ui/theme.ts.
	 */
	uiTheme: string;
	locale: LocalePreference;
	editorFontSize: number;
	/**
	 * UI chrome font (sidebars, toolbars, settings). Empty = app default
	 * (platform system UI). Also accepts built-in stacks
	 * (`system` | `geist` | `serif` | `mono`) or a system family name
	 * discovered via `list_system_fonts`.
	 */
	interfaceFontFamily: string;
	/**
	 * Markdown / notes body font. Empty = inherit interface / app default.
	 * Same value vocabulary as {@link interfaceFontFamily}.
	 */
	textFontFamily: string;
	/**
	 * Monospace font for code blocks, frontmatter, and `font-mono` UI.
	 * Empty = app default mono stack. Same value vocabulary as above.
	 */
	monoFontFamily: string;
	/**
	 * Markdown editor body line-height (unitless multiplier). Orthogonal to
	 * {@link uiScale}. Typical range 1.4–2.0; default 1.6.
	 */
	editorLineHeight: number;
	/**
	 * Global UI scale multiplier. Affects font-size, spacing, and the title bar,
	 * so toolbar buttons grow together with the rest of the interface.
	 * Range 0.5–2.0 in whole-percent steps; default 1.0 (100%).
	 */
	uiScale: number;
	/** Show the WYSIWYG formatting toolbar above Markdown/notes editors. */
	showEditorToolbar: boolean;
	/**
	 * Font size of the cited excerpt inside `![[wikilink]]` embeds (px, before
	 * UI scale): annotation location, quote, and translation, plus a Markdown
	 * embed's body. The card title stays on the callout scale. Annotation notes
	 * follow `editorFontSize`. Range 12–20; default 13.
	 */
	wikiEmbedFontSize: number;
	/**
	 * Max width of the Markdown editor column in CSS px. `0` means the column
	 * fills the pane. Not multiplied by {@link uiScale}.
	 */
	markdownMaxWidth: number;
	// Agent (local UI prefs; registry lives in Host agents.json)
	/** Global permission handling applied to every agent run. */
	agentPermissionMode: AgentPermissionMode;
	/**
	 * After magic-wand import / single-paper Download, auto-run paper-reader
	 * when assets are ready and catalog `is_read` is false.
	 * Default **off**; manual runs from the file tree still work.
	 */
	autoPaperReader: boolean;
	/** Language forced onto every agent response and generated notes. */
	aiResponseLanguage: AiResponseLanguage;
	/**
	 * Free-form user preference instructions injected into every agent
	 * prompt envelope (Composer, paper-reader, workflows, …). Empty = off.
	 */
	agentPersonalPrompt: string;
	/**
	 * Agent seat + model for PDF selection Ask dialogs (划词提问).
	 * Independent of Chat's current agent and of translate.agentId.
	 * Empty agentId / modelId = follow app default agent / that agent's model pref.
	 */
	pdfAsk: PdfAskSettings;
	/**
	 * Agent seat + model for the background paper-reader (精读) workflow.
	 * Independent of Chat's current agent and of `pdfAsk`.
	 * Empty = follow app default agent / that agent's model pref.
	 */
	paperReader: PaperReaderSettings;
	/**
	 * OpenAI-compatible embedding endpoint (BYOK) for arxiv daily recommendation
	 * and other semantic features. All fields empty = feature disabled.
	 */
	embedding: EmbeddingSettings;
	/** Application-level translation service (free MT + BYOA Agent). */
	translate: TranslateSettings;
	/** PDF layout-analysis backend (local ONNX or remote PP-StructureV3). */
	layout: LayoutSettings;
	/**
	 * Config reminders dismissed with "don't remind me again". Ids come from
	 * {@link CONFIG_REMINDER_IDS}; unknown values are dropped on normalize.
	 */
	dismissedReminders: ConfigReminderId[];
	/**
	 * Decision-layer provider (System One: TypeSafe jEV / System Duo vLLM-SR /
	 * Cloudflare Clef / compatible). `provider` selects a preset; base URL +
	 * model are editable so the OpenAI Decisions API is available via `openai`.
	 */
	decision: DecisionSettings;
};

/**
 * Decision-layer provider ids. `custom` accepts any System One endpoint.
 * `vllm-sr` targets System Duo (`https://app.vllm-sr.ai/v1/systemone`).
 * `openai` targets the public OpenAI Decisions API (`/v1/decisions`).
 */
export type DecisionProviderId =
	| "jev"
	| "vllm-sr"
	| "clef"
	| "openai"
	| "custom";

export const DECISION_PROVIDER_IDS: readonly DecisionProviderId[] = [
	"jev",
	"vllm-sr",
	"clef",
	"openai",
	"custom",
] as const;

export function isDecisionProviderId(v: unknown): v is DecisionProviderId {
	return (
		typeof v === "string" &&
		(DECISION_PROVIDER_IDS as readonly string[]).includes(v)
	);
}

/** Decision-layer provider settings (System One + OpenAI Decisions). */
export type DecisionSettings = {
	/** Selected vendor preset. */
	provider: DecisionProviderId;
	/** API key; masked (`*`) when echoed back from the Host. */
	apiKey: string;
	/** Endpoint. System One: `…/v1/systemone`. OpenAI: `…/v1/decisions`. */
	baseUrl: string;
	/** Model id injected into every request, e.g. `jev-latest` or `gpt-6-luna`. */
	model: string;
	/** Enable the experimental smart-highlight action in the PDF toolbar. */
	smartHighlight: boolean;
	/** In-flight smart-highlight batches. One of 1, 2, 4, 16. */
	smartHighlightConcurrency: number;
	/** Scoring questions per request. One of 8, 16, 32, 64. */
	smartHighlightQuestionLimit: number;
	/** Seconds for one smart-highlight batch, counted from send. */
	smartHighlightTimeoutSecs: number;
};

/**
 * Config reminders the app may surface once per session; "don't remind again"
 * persists the id in {@link AppSettings.dismissedReminders}.
 * - `layout-local-model`: local ONNX layout analysis costs memory / CPU.
 * - `network-proxy`: a network request failed while no proxy is configured.
 */
export const CONFIG_REMINDER_IDS = [
	"layout-local-model",
	"network-proxy",
] as const;
export type ConfigReminderId = (typeof CONFIG_REMINDER_IDS)[number];

export function isConfigReminderId(value: unknown): value is ConfigReminderId {
	return (
		typeof value === "string" &&
		(CONFIG_REMINDER_IDS as readonly string[]).includes(value)
	);
}

/** PDF selection Ask (question popover) agent/model prefs. */
export type PdfAskSettings = {
	/** Empty = follow registry default agent. */
	agentId: string;
	/** Empty = follow loadModelPref(agentId). */
	modelId: string;
};

export type PaperReaderSettings = {
	/** Empty = follow registry default agent. */
	agentId: string;
	/** Empty = follow loadModelPref(agentId). */
	modelId: string;
};

/**
 * Embedding credential source: the built-in provider (Host-injected) or a
 * custom OpenAI-compatible BYOK endpoint.
 */
export type EmbeddingSource = "builtin" | "custom";

/** OpenAI-compatible embedding endpoint (BYOK). All-empty = disabled. */
export type EmbeddingSettings = {
	/**
	 * Credential source. The Host wire type is a plain string (empty = unset);
	 * `normalizeEmbeddingSettings` narrows it to this union at the boundary.
	 */
	source: EmbeddingSource;
	/** Endpoint base, e.g. `https://api.openai.com/v1`. Empty = unset. */
	baseUrl: string;
	/** BYOK secret; masked (`*`) when echoed back from the Host. */
	apiKey: string;
	/** Embedding model id, e.g. `text-embedding-3-small`, `BAAI/bge-m3`. */
	model: string;
};
