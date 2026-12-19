import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { AgentTranslateService } from "@/lib/translate/services/agent";
import { makeCommercialMtService } from "@/lib/translate/services/commercial";
import { makeFreeMtService } from "@/lib/translate/services/free";

export {
	isCommercialTranslateProvider,
	isFreeMtProvider,
	isTranslateProviderId,
} from "@/lib/settings/translate-providers";

import type { TranslateService } from "@/lib/translate/types";
import {
	COMMERCIAL_MT_PROVIDER_IDS,
	FREE_MT_PROVIDER_IDS,
} from "@/lib/translate/types";

/**
 * Free web engines + BYOA Agent (no paid APIs).
 * Derived from FREE_MT_PROVIDER_IDS — the single ordered provider list.
 */
export const TRANSLATE_SERVICES: TranslateService[] = [
	...FREE_MT_PROVIDER_IDS.map(makeFreeMtService),
	...COMMERCIAL_MT_PROVIDER_IDS.map(makeCommercialMtService),
	AgentTranslateService,
];

export function getTranslateService(id: string): TranslateService | undefined {
	return TRANSLATE_SERVICES.find((s) => s.id === id);
}

/** Providers shown in Settings Select. */
export function listSelectableProviders(): TranslateService[] {
	return TRANSLATE_SERVICES.filter(
		(service) => service.id !== "agentero" || accountSurfaceEnabled,
	);
}
