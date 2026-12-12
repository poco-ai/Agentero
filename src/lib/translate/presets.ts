import {
	COMMERCIAL_MT_DEFAULT_BASE_URLS,
	COMMERCIAL_MT_DOCS_URLS,
	type CommercialTranslateProviderId,
} from "@/lib/translate/types";

export type OpenAiCompatibleTranslatePresetId =
	| "openai"
	| "minicpm5-2b"
	| "tencent-hy-mt3-1.8b";

export type OpenAiCompatibleTranslatePreset = {
	id: OpenAiCompatibleTranslatePresetId;
	/** i18n key under settings:translate.providerConfig.baseUrl.presets.* */
	nameKey: "openai" | "minicpm52b" | "tencentHyMt3Lite";
	baseUrl: string;
	/** Default model id applied on pick; empty keeps a custom model or clears another preset's model. */
	model: string;
	/** Console / key-creation URL opened by "Get an API Key". */
	docsUrl: string;
	/** Hostnames recognized as this preset (including regional / legacy aliases). */
	matchHosts: readonly string[];
};

export const OPENAI_COMPATIBLE_TRANSLATE_PRESETS: readonly OpenAiCompatibleTranslatePreset[] =
	[
		{
			id: "openai",
			nameKey: "openai",
			baseUrl: COMMERCIAL_MT_DEFAULT_BASE_URLS.openaiCompatible,
			model: "",
			docsUrl: COMMERCIAL_MT_DOCS_URLS.openaiCompatible,
			matchHosts: ["api.openai.com"],
		},
		{
			id: "minicpm5-2b",
			nameKey: "minicpm52b",
			baseUrl: "https://api.modelbest.cn/v1",
			model: "MiniCPM5-2B",
			docsUrl: "https://platform.modelbest.cn",
			matchHosts: ["api.modelbest.cn", "api.modelbest.ai"],
		},
		{
			id: "tencent-hy-mt3-1.8b",
			nameKey: "tencentHyMt3Lite",
			baseUrl: "https://tokenhub.tencentcloudmaas.com/v1",
			model: "hy-mt3-lite",
			docsUrl: "https://console.cloud.tencent.com/tokenhub",
			matchHosts: [
				"tokenhub.tencentcloudmaas.com",
				"tokenhub-intl.tencentcloudmaas.com",
				"tokenhub-us.tencentcloudmaas.com",
				"tokenhub.tencentcloudmaas.tech",
				"tokenhub-intl.tencentcloudmaas.tech",
				"tokenhub-us.tencentcloudmaas.tech",
				"tokenhub.tencentmaas.com",
			],
		},
	];

function normalizeBaseUrl(raw: string | undefined): string {
	return (raw ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

function hostnameOf(raw: string): string | null {
	try {
		return new URL(raw).hostname.toLowerCase();
	} catch {
		return null;
	}
}

/**
 * Match a Base URL to a built-in OpenAI-compatible preset.
 * Empty Base URL maps to the default OpenAI preset; unknown URLs return null.
 */
export function matchOpenAiCompatibleTranslatePreset(
	baseUrl: string | undefined,
): OpenAiCompatibleTranslatePreset | null {
	const normalized = normalizeBaseUrl(baseUrl);
	if (!normalized) {
		return OPENAI_COMPATIBLE_TRANSLATE_PRESETS[0] ?? null;
	}
	const exact = OPENAI_COMPATIBLE_TRANSLATE_PRESETS.find(
		(preset) => normalizeBaseUrl(preset.baseUrl) === normalized,
	);
	if (exact) return exact;
	const host = hostnameOf(normalized);
	if (!host) return null;
	return (
		OPENAI_COMPATIBLE_TRANSLATE_PRESETS.find((preset) =>
			preset.matchHosts.includes(host),
		) ?? null
	);
}

/**
 * Resolve the external "Get an API Key" URL for a commercial translate provider.
 * For OpenAI-compatible endpoints, tracks the matched Base URL preset.
 */
export function resolveCommercialMtDocsUrl(
	id: CommercialTranslateProviderId,
	baseUrl?: string,
): string {
	if (id !== "openaiCompatible") {
		return COMMERCIAL_MT_DOCS_URLS[id];
	}
	return (
		matchOpenAiCompatibleTranslatePreset(baseUrl)?.docsUrl ??
		COMMERCIAL_MT_DOCS_URLS.openaiCompatible
	);
}

/**
 * Compute the config draft patch when picking an OpenAI-compatible preset.
 * Presets with a fixed model populate it; switching back to a generic preset
 * clears another preset's prefilled model while preserving custom model ids.
 */
export function applyOpenAiCompatibleTranslatePreset(
	preset: OpenAiCompatibleTranslatePreset,
	currentModel: string,
): { baseUrl: string; model?: string } {
	if (preset.model) {
		return { baseUrl: preset.baseUrl, model: preset.model };
	}
	const trimmedCurrent = currentModel.trim();
	const isOtherPresetModel = OPENAI_COMPATIBLE_TRANSLATE_PRESETS.some(
		(item) => item.model && item.model === trimmedCurrent,
	);
	return isOtherPresetModel
		? { baseUrl: preset.baseUrl, model: "" }
		: { baseUrl: preset.baseUrl };
}
