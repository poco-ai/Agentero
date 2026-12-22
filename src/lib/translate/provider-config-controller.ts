/**
 * Pure non-React controller helpers for the Translate settings pane:
 * provider ordering & filtering, API key draft/mask handling, URL normalization,
 * confirm preparation, prompt template validation, and probe helpers.
 */

import { hasSecret, isSecretMask, maskSecret } from "@/lib/core/secret-mask";
import type {
	CommercialTranslateProviderId,
	TranslateProviderConfig,
	TranslateProviderId,
} from "@/lib/settings";
import { BUILTIN_PROVIDER_ID } from "@/lib/settings/builtin";
import { HOST_SETTINGS } from "@/lib/settings/host-defaults";
import { DEFAULT_TRANSLATE_SETTINGS } from "@/lib/settings/translate-defaults";
import {
	COMMERCIAL_MT_PROVIDER_IDS,
	FREE_MT_PROVIDER_IDS,
	type FreeMtProbeMap,
	type FreeMtProbeStatus,
	isCommercialProviderConfigured,
	isCommercialTranslateProvider,
	listSelectableProviders,
	translateSystemTemplateIssue,
	translateUserTemplateIssue,
} from "@/lib/translate";
import { extraRequestBodyIssue } from "@/lib/translate/request-options";
import type { ProbeStatus } from "@/lib/ui/probe-status";

export type ProviderStatusKind = FreeMtProbeStatus | "unconfigured";

export const PROBE_LABEL_KEYS = {
	ok: "translate.provider.probeOk",
	fail: "translate.provider.probeFail",
	probing: "translate.provider.probeProbing",
	idle: "translate.provider.probeIdle",
} as const satisfies Record<ProbeStatus, string>;

/**
 * API service cards lead with the generic OpenAI-compatible endpoint; the
 * vendor-specific engines keep their canonical order.
 */
export const API_SERVICE_PROVIDER_IDS: CommercialTranslateProviderId[] = [
	"openaiCompatible",
	...COMMERCIAL_MT_PROVIDER_IDS.filter((id) => id !== "openaiCompatible"),
];

/** Resolve API key for save/probe: draft wins; otherwise keep stored (may be mask). */
export function resolveApiKeyDraft(
	draft: string | undefined,
	stored: string,
): string {
	if (draft !== undefined) return draft.trim();
	return stored.trim();
}

/** Displayed password-input value: live draft, or masked stored secret, or empty. */
export function displayMaskedApiKey(
	draftKey: string | undefined,
	storedApiKey: string,
): string {
	if (draftKey !== undefined) return draftKey;
	if (!hasSecret(storedApiKey)) return "";
	return isSecretMask(storedApiKey) ? storedApiKey : maskSecret(storedApiKey);
}

/**
 * Normalize an API-key input change so typing over a displayed mask starts a
 * fresh draft instead of appending characters to the mask.
 */
export function normalizeApiKeyInput(
	nextValue: string,
	draftKey: string | undefined,
	storedApiKey: string,
): string {
	const shownMask =
		draftKey === undefined && hasSecret(storedApiKey)
			? isSecretMask(storedApiKey)
				? storedApiKey
				: maskSecret(storedApiKey)
			: null;
	if (
		shownMask != null &&
		(nextValue === shownMask || nextValue.startsWith(shownMask))
	) {
		return nextValue.startsWith(shownMask)
			? nextValue.slice(shownMask.length)
			: nextValue;
	}
	return nextValue;
}

/** Trim whitespace and trailing slashes from a provider base URL. */
export function normalizeProviderBaseUrl(value: string): string {
	return value.trim().replace(/\/+$/, "");
}

/** Clamp auto-import translation concurrency to the host-supported range. */
export function clampImportConcurrency(rawValue: string): number {
	const parsed = Number(rawValue);
	return Number.isFinite(parsed)
		? Math.min(
				HOST_SETTINGS.maxImportConcurrency,
				Math.max(1, Math.round(parsed)),
			)
		: DEFAULT_TRANSLATE_SETTINGS.autoTranslateImportConcurrency;
}

/** Merge stored commercial provider config with an in-progress UI draft. */
export function mergeCommercialProviderDraft(
	stored: TranslateProviderConfig,
	draft: Partial<TranslateProviderConfig> | undefined,
): TranslateProviderConfig {
	return {
		...stored,
		...draft,
		apiKey: resolveApiKeyDraft(draft?.apiKey, stored.apiKey),
	};
}

export type ConfirmCommercialProviderResult =
	| {
			ok: false;
			reason: "extraRequestBody";
			issue: NonNullable<ReturnType<typeof extraRequestBodyIssue>>;
	  }
	| { ok: false; reason: "unconfigured" }
	| {
			ok: true;
			toSave: TranslateProviderConfig;
			maskedCfg: TranslateProviderConfig;
	  };

/** Validate, merge, and produce both persisted and UI-masked provider configs. */
export function prepareCommercialProviderConfirm(
	providerId: CommercialTranslateProviderId,
	stored: TranslateProviderConfig,
	draft: Partial<TranslateProviderConfig> | undefined,
): ConfirmCommercialProviderResult {
	const toSave = mergeCommercialProviderDraft(stored, draft);
	if (providerId === "openaiCompatible") {
		const issue = extraRequestBodyIssue(toSave.extraRequestBody);
		if (issue) {
			return { ok: false, reason: "extraRequestBody", issue };
		}
	}
	if (!isCommercialProviderConfigured(providerId, toSave)) {
		return { ok: false, reason: "unconfigured" };
	}
	const displayMask = isSecretMask(toSave.apiKey)
		? toSave.apiKey
		: maskSecret(toSave.apiKey);
	return {
		ok: true,
		toSave,
		maskedCfg: { ...toSave, apiKey: displayMask },
	};
}

/** Build the initial `"probing"` map for all non-builtin free MT providers. */
export function buildInitialFreeMtProbeMap(): FreeMtProbeMap {
	const initial: FreeMtProbeMap = {};
	for (const id of FREE_MT_PROVIDER_IDS) {
		if (id === BUILTIN_PROVIDER_ID) continue;
		initial[id] = "probing";
	}
	return initial;
}

/**
 * Filter selectable providers: free MT and Agent always; hosted Agentero only
 * when account surface is enabled (handled by `listSelectableProviders`);
 * commercial providers only when configured or currently selected.
 */
export function filterSelectableTranslateProviders(
	selectedProvider: TranslateProviderId,
	getProviderConfig: (
		id: CommercialTranslateProviderId,
	) => TranslateProviderConfig,
) {
	return listSelectableProviders().filter((s) => {
		if (!isCommercialTranslateProvider(s.id)) return true;
		if (selectedProvider === s.id) return true;
		return isCommercialProviderConfigured(s.id, getProviderConfig(s.id));
	});
}

export type SystemPromptValidation =
	| { ok: false; unknownNames: string[] }
	| { ok: true; trimmed: string; changed: boolean };

/** Validate and normalize a custom system prompt draft on blur. */
export function validateSystemPromptDraft(
	rawDraft: string,
	storedSystem: string,
	storedLegacyPrompt: string,
): SystemPromptValidation {
	const trimmed = rawDraft.trim().slice(0, HOST_SETTINGS.maxTemplateChars);
	const issue = translateSystemTemplateIssue(trimmed);
	if (issue?.kind === "unknown") {
		return { ok: false, unknownNames: issue.names };
	}
	const stored = storedSystem || storedLegacyPrompt;
	const unchanged =
		trimmed === stored && (!storedLegacyPrompt || !storedSystem);
	return { ok: true, trimmed, changed: !unchanged };
}

export type UserPromptValidation =
	| { ok: false; kind: "unknown"; unknownNames: string[] }
	| { ok: false; kind: "missingText" }
	| { ok: true; trimmed: string; changed: boolean };

/** Validate and normalize a custom user prompt draft on blur. */
export function validateUserPromptDraft(
	rawDraft: string,
	storedUser: string,
): UserPromptValidation {
	const trimmed = rawDraft.trim().slice(0, HOST_SETTINGS.maxTemplateChars);
	const issue = translateUserTemplateIssue(trimmed);
	if (issue?.kind === "unknown") {
		return { ok: false, kind: "unknown", unknownNames: issue.names };
	}
	if (issue?.kind === "missingText") {
		return { ok: false, kind: "missingText" };
	}
	return { ok: true, trimmed, changed: trimmed !== storedUser };
}
