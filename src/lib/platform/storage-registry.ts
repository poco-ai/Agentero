/**
 * Central registry of Web Storage keys (localStorage / sessionStorage) and
 * transparent one-time migration from legacy key names.
 */

import type { StorageLike } from "./storage";

export const STORAGE_KEYS = {
	chromeLayout: "agentero.layout.chrome.v2",
	workspaceLayoutPrefix: "agentero.layout.workspace.v2::",
	agentRoles: "agentero.agent-roles.v1",
	agentModelPreference: "agentero-agent-model-pref",
	agentModelFavorites: "agentero-agent-model-favorites",
	agentModelCatalog: "agentero-agent-model-catalog",
	agentAcpCommands: "agentero-agent-acp-commands",
	composerQuickActions: "agentero.composer-quick-actions.v1",
	composerStatePrefix: "agentero-agent-composer-state-v1",
	agentHistoryTitles: "agentero.agent-history-titles.v1",
	agentHistoryTitleOverrides: "agentero.agent-history-title-overrides.v1",
	agentEmptySessions: "agentero.agent-empty-sessions.v1",
	agentDismissedSessions: "agentero.agent-dismissed-sessions.v1",
	agentRecentMentionsPrefix: "agentero-agent-mention-recent-v1",
	agentReasoningEffort: "agentero-agent-reasoning-effort-pref",
	agentSessionHistory: "agentero.harness-history.v1",
	swarmSessionLinks: "agentero.swarm-session-links.v1",
	graphNodeStyle: "agentero-graph-node-style-v1",
	markdownScroll: "agentero-md-scroll",
	featureTourProgress: "agentero-feature-tour-progress-v2",
	paperExportPreferences: "agentero-paper-export-prefs.v1",
	pdfCardWidths: "agentero-pdf-card-widths",
	pdfMarkupShapes: "agentero-pdf-markup-shapes",
	pdfReadingPosition: "agentero-pdf-reading-pos",
	pdfViewMode: "agentero-pdf-view-mode",
	pdfBilingualMigration: "agentero-pdf-view-mode-bilingual-v1",
	plazaDeadlines: "plaza:ccf-deadlines:v2",
	plazaStarred: "plaza:ccf-starred:v1",
	plazaStarredCardVisible: "plaza:ccf-starred-card-visible:v1",
	plazaHuggingFacePreferences: "plaza:huggingface:prefs",
	sidebarLauncherPins: "agentero-sidebar-launcher-pins-v1",
	texProjects: "agentero.texProjects.v1",
	texEngineByRoot: "agentero.texEngineByRoot",
	instructionsPrefix: "agentero-instructions::",
	translationPrefix: "agentero:translation:",
	remoteSessionMeta: "agentero-remote-session-meta",
	recentRemoteVaults: "agentero-recent-remote-vaults",
	paperNote: "agentero.paperNote.v1",
	writingGithub: "agentero.writing.github.v1",
	writing: "agentero.writing.v1",
	writingOutline: "agentero.writing.outline.v1",
	writingSyncMode: "agentero.writing.syncMode.v1",
	sessionMetaPrefix: "agentero.agent-session-meta.v2:",
	/** Per-window vault binding (sessionStorage — isolated across ⌘N windows). */
	sessionVault: "agentero-session-vault-path",
	/** Last opened local vault for "restore last vault" on the primary window (localStorage). */
	lastVault: "agentero-vault-path",
	/** MRU local vault list for the welcome screen (localStorage). */
	recentVaults: "agentero-recent-vaults",
	/** Remembered Zotero migration dialog options (localStorage). */
	zoteroMigrateOpts: "agentero.v1.zotero.opts",
	/** Remembered Zotero sync dialog options (localStorage). */
	zoteroSyncOpts: "agentero.v1.zotero.sync.opts",
	/** Per-vault Library card back property ID list prefix (localStorage). */
	libraryCardBackFieldsPrefix: "agentero.library.cardBackFields.v1::",
	/** Desktop Library view mode (table / cards) preference (localStorage). */
	libraryViewMode: "agentero-library-view-mode",
	/** Plain-text/TeX editor font size preference (localStorage). */
	textEditorFontSize: "agentero-text-editor-font-size",
	/** PDF page paper tone preference (localStorage). */
	pdfPaperTone: "agentero-pdf-color-scheme",
	/** Plaza arXiv recommendation selected categories (localStorage). */
	plazaArxivRecCategories: "plaza:arxiv-rec:categories",
	/** Plaza embedded webview last-path key prefix (localStorage). */
	plazaWebFramePrefix: "agentero:plaza:",
	/** Agent work-status hidden/collapsed section prefs (localStorage). */
	agentWorkStatusPrefs: "agentero.agent-work-status.v1",
	/** Institution proxy last health-check timestamp prefix (localStorage). */
	institutionProxyCheckedPrefix: "institution-proxy-checked:",
	/** Mobile Agent per-scope storage prefix (localStorage). */
	mobileAgentPrefix: "agentero-mobile-agent:",
	/** Mobile offline library recent paper ids prefix (localStorage). */
	mobileRecentPrefix: "mobile-recent:",
	/** Mobile offline shelf prefix (localStorage). */
	mobileShelfPrefix: "mobile-shelf:",
	/** Mobile PDF reading position prefix (localStorage). */
	mobilePdfPositionPrefix: "mobile-pdf-position:",
	/** Mobile PDF version hash prefix (localStorage). */
	mobilePdfVersionPrefix: "mobile-pdf-version:",
	/** Mobile inbox queue prefix (localStorage). */
	mobileInboxPrefix: "mobile-inbox:",
	/** Mobile inbox drafts prefix (localStorage). */
	mobileInboxDraftsPrefix: "mobile-inbox-drafts:",
	/** Mobile reader note draft prefix (localStorage). */
	mobileNoteDraftPrefix: "agentero-note-draft:",
} as const;

export const LEGACY_STORAGE_KEYS = {
	shellLayout: "agentero.shellLayout.v1",
	paperInfoHeight: "agentero.paperInfoHeight",
	notesSplitRatio: "agentero.notesSplitRatio.v1",
	texReviewWidth: "agentero-tex-review-width",
	openTabs: "agentero-open-tabs",
	openTabsRollback: "agentero-open-tabs.rollback",
	openTabsMigrated: "agentero-open-tabs.migrated",
	sidebarTabs: "agentero-sidebar-tabs",
	settings: "agentero-settings",
	sessionMeta: "agentero.agent-session-meta.v1",
	/** Pre-separation sessionStorage key that collided with `lastVault`. */
	sessionVault: "agentero-vault-path",
	/** Pre-rename Zotero migration options key. */
	zoteroMigrateOpts: "motif.zotero.opts",
	/** Pre-rename Zotero sync options key. */
	zoteroSyncOpts: "motif.zotero.sync.opts",
} as const;

function defaultLocalStorage(): StorageLike | null {
	try {
		if (typeof localStorage === "undefined") return null;
		return localStorage;
	} catch {
		return null;
	}
}

/**
 * Read `newKey` from storage; if absent, fall back to `legacyKey`, copy its
 * value to `newKey`, and remove `legacyKey` best-effort.
 */
export function readMigratedStorageItem(
	newKey: string,
	legacyKey: string,
	storage: StorageLike | null | undefined = defaultLocalStorage(),
): string | null {
	if (!storage) return null;
	try {
		const current = storage.getItem(newKey);
		if (current != null && current !== "") return current;
		const legacy = storage.getItem(legacyKey);
		if (legacy == null || legacy === "") return null;
		try {
			storage.setItem(newKey, legacy);
			storage.removeItem(legacyKey);
		} catch {
			// quota / private mode: still return the legacy value for this session
		}
		return legacy;
	} catch {
		return null;
	}
}

/**
 * Read and JSON-parse `newKey`, transparently migrating from `legacyKey` on
 * first read. Returns `fallback` when missing, corrupt, or unavailable.
 */
export function readMigratedJsonStorage<T>(
	newKey: string,
	legacyKey: string,
	fallback: T,
	storage: StorageLike | null | undefined = defaultLocalStorage(),
): T {
	const raw = readMigratedStorageItem(newKey, legacyKey, storage);
	if (raw == null) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}
