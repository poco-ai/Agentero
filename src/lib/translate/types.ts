/**
 * Application-level translation service types.
 * Architecture mirrors zotero-pdf-translate's pluggable TranslateService table.
 */

import type {
	TranslateProviderConfig,
	TranslateProviderId,
} from "@/lib/settings/translate-providers";

export * from "@/lib/settings/translate-providers";

export type TranslateServiceType = "sentence" | "word";

/** Mutable task state (aligned with Zotero PDF Translate `data`). */
export type TranslateTask = {
	text: string;
	sourceLang: string;
	targetLang: string;
	result?: string;
	error?: string;
	context?: {
		page?: number;
		paperId?: string;
		quote?: string;
		/** e.g. "pdf-selection" */
		surface?: string;
		dictionary?: boolean;
		dictionarySurrounding?: string;
		dictionaryReference?: string;
	};
};

export type TranslateRunOptions = {
	/** Resolved terminology constraint for this source text. */
	glossary?: string;
	/** Override settings.provider for this call. */
	providerId?: TranslateProviderId;
	/** Current BYOK provider config, resolved from settings. */
	providerConfig?: TranslateProviderConfig;
	/** Streaming increments, for providers that stream (Bilibili Translate). */
	onDelta?: (chunk: string) => void;
	/**
	 * Agent path: custom prompt override; defaults to
	 * settings.translate.customPrompt (set by `runTranslate`).
	 */
	customPrompt?: string;
	/** Wins over `customPrompt`. Defaults to settings.translate.customSystem. */
	customSystem?: string;
	/** Defaults to settings.translate.customUser. */
	customUser?: string;
	/**
	 * Agent path: inject runner so lib/ does not depend on ACP wiring.
	 * Streaming is the caller's concern; this returns the final string when used.
	 */
	agent?: {
		runOnce: (prompt: string) => Promise<string>;
	};
};

export type TranslateService = {
	id: TranslateProviderId;
	type: TranslateServiceType;
	/** i18n key under settings:translate.provider.* */
	nameKey: string;
	requireSecret: boolean;
	requireExternalConfig?: boolean;
	/** MT engines call Host; agent uses ACP. */
	kind: "free-mt" | "commercial-mt" | "agent";
	translate: (task: TranslateTask, opts: TranslateRunOptions) => Promise<void>;
};
