import type { OpenReviewNote } from "@/generated/bindings";
import i18n from "@/i18n";
import { loadSettings } from "@/lib/settings";
import {
	isCommercialTranslateProvider,
	langsFromSettings,
	runTranslate,
} from "@/lib/translate";
import {
	splitTranslationChunks,
	TRANSLATE_BATCH_CHARS,
} from "@/lib/translate/chunks";
import { prepareOpenReviewAgent } from "./openreview-agent";

// Keep scores, decisions and attribution exactly as published. Use the source
// text as the key so repeated passages in a thread need only one translation.
export function reviewPassages(notes: OpenReviewNote[]): string[] {
	const passages = notes.flatMap((note) => [
		note.summary,
		note.strengths,
		note.weaknesses,
		note.questions,
		note.text,
	]);
	return [...new Set(passages.filter((s): s is string => !!s?.trim()))];
}

/** Translate one expanded discussion in order. A provider can return after
 * Stop, but no subsequent passage should leave the device in that case. */
export async function translateReviewPassages(
	passages: string[],
	signal: AbortSignal,
	onProgress: (done: number, total: number) => void,
) {
	const settings = loadSettings().translate;
	const { sourceLang, targetLang } = langsFromSettings(settings, i18n.language);
	const options = {
		providerId: settings.provider,
		providerConfig: isCommercialTranslateProvider(settings.provider)
			? settings.providerConfigs[settings.provider]
			: undefined,
		customPrompt: settings.customPrompt,
		customSystem: settings.customSystem,
		customUser: settings.customUser,
		agent:
			settings.provider === "agent"
				? { runOnce: await prepareOpenReviewAgent("translate", signal) }
				: undefined,
	};
	const translated = new Map<string, string>();
	for (const passage of passages) {
		const parts: string[] = [];
		for (const text of splitTranslationChunks(passage, TRANSLATE_BATCH_CHARS)) {
			signal.throwIfAborted();
			if (!text.trim()) continue;
			const result = await runTranslate(
				{ text, sourceLang, targetLang, context: { surface: "openreview" } },
				options,
			);
			signal.throwIfAborted();
			parts.push(result);
		}
		translated.set(passage, parts.join("\n\n"));
		onProgress(translated.size, passages.length);
	}
	return translated;
}
