import terms from "./data/ai-terms.json";
import {
	glossaryConstraint,
	normalizeTermKey,
	parseGlossary,
} from "./glossary";

export const TERMINOLOGY_REVISION = "ai-abc74818-ecdict-bc015ed-compounds-v4";
const dictionaryKeys = new Set(
	terms.flatMap((term) => term.aliases.map(normalizeTermKey)),
);
export const isKnownDictionaryTerm = (text: string) =>
	dictionaryKeys.has(normalizeTermKey(text));
export function excludesAiSense(text: string): boolean {
	return /master of laws|law degree|law school|voltage|electrical transformer|power transformer/i.test(
		text,
	);
}
export function hasAiContext(text: string): boolean {
	return (
		!excludesAiSense(text) &&
		/model|neural|attention|token|inference|learning|embedding|gpu|transformer|llm|kv cache|rag|lora/i.test(
			text,
		)
	);
}
export function defaultGlossaryConstraint(
	input: string,
	text: string,
	targetLang: string,
): string {
	const user = parseGlossary(input);
	const defaults =
		targetLang === "zh-CN" && hasAiContext(text)
			? terms.flatMap((term) =>
					term.aliases.map(
						(alias) => [alias, term.translation] as [string, string],
					),
				)
			: [];
	const overridden = new Set(user.map(([key]) => key.toLowerCase()));
	const builtin = defaults.filter(
		([key]) => !overridden.has(key.toLowerCase()),
	);
	return glossaryConstraint(
		JSON.stringify(Object.fromEntries([...builtin, ...user])),
		text,
	);
}
