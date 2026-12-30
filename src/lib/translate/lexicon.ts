import { commands, type DictionaryEntry } from "@/generated/bindings";
import i18n from "@/i18n";
import { callCommandResult } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";
import { normalizeTermKey } from "./glossary";
import { excludesAiSense, hasAiContext } from "./terminology";

const cache = new Map<string, DictionaryEntry[]>();
const MAX_ENTRIES = 256;
// Backslash-escaped brackets would be read as TeX display math by MessageResponse.
const escapeMarkdown = (value: string) =>
	value
		.replace(/[\\`*_{}<>]/g, "\\$&")
		.replaceAll("[", "&#91;")
		.replaceAll("]", "&#93;");

function remember(key: string, entries: DictionaryEntry[]) {
	cache.set(key, entries);
	while (cache.size > MAX_ENTRIES)
		cache.delete(cache.keys().next().value as string);
}

/** Resolve a sentence's distinct uncached terms in a single local IPC call. */
export async function lookupChineseTerms(terms: readonly string[]) {
	const found = new Map<string, DictionaryEntry[]>();
	if (!isTauri()) return found;
	const missing = new Map<string, string[]>();
	for (const term of new Set(terms)) {
		if (!term) continue;
		const key = JSON.stringify([normalizeTermKey(term), "zh-CN"]);
		const hit = cache.get(key);
		if (hit) found.set(term, hit);
		else {
			const aliases = missing.get(key);
			if (aliases) aliases.push(term);
			else missing.set(key, [term]);
		}
	}
	if (!missing.size) return found;
	try {
		const queries = Array.from(missing.values(), (aliases) => aliases[0]);
		const result = await callCommandResult(() =>
			commands.dictionaryLookupMany(queries),
		);
		if (result.status !== "ok" || result.data.length !== queries.length)
			return new Map<string, DictionaryEntry[]>();
		let i = 0;
		for (const [key, aliases] of missing) {
			const entries = result.data[i++];
			remember(key, entries);
			for (const term of aliases) found.set(term, entries);
		}
		return found;
	} catch {
		// A partial set could turn an ambiguous match into a false positive.
		return new Map<string, DictionaryEntry[]>();
	}
}

/** No credentials or network. Missing/damaged resources fall back to the provider. */
export async function lookupDictionary(
	text: string,
	targetLang: string,
): Promise<DictionaryEntry[]> {
	if (!isTauri()) return [];
	const key = JSON.stringify([normalizeTermKey(text), targetLang]);
	const hit = cache.get(key);
	if (hit) {
		cache.delete(key);
		cache.set(key, hit);
		return hit;
	}
	try {
		const result = await callCommandResult(() =>
			commands.dictionaryLookup(text, targetLang),
		);
		if (result.status !== "ok") return [];
		remember(key, result.data);
		return result.data;
	} catch {
		return [];
	}
}

export function renderDictionaryEntries(
	entries: DictionaryEntry[],
	targetLang: string,
): string {
	return entries
		.map((entry) => {
			const source =
				entry.source === "ecdict"
					? "ECDICT"
					: entry.source === "ai-engineering"
						? i18n.t("selection.dictionaryAiEngineeringSource", {
								ns: "viewer",
							})
						: "AI/LLM Glossary";
			const url =
				entry.source === "ecdict"
					? "https://github.com/skywind3000/ECDICT"
					: entry.sourceUrl;
			const meaning =
				targetLang === "en" ? entry.definition : entry.translation;
			return [
				entry.phonetic ? `/${escapeMarkdown(entry.phonetic)}/` : "",
				...meaning
					.split("\n")
					.filter(Boolean)
					.map((line) => {
						const pos = line.match(
							/^(n|v|vt|vi|a|adj|ad|adv|abbr|prep|conj|pron|interj)\.\s*(.*)$/,
						);
						return pos
							? `**${pos[1]}.** ${escapeMarkdown(pos[2])}`
							: escapeMarkdown(line);
					}),
				`[${source}](${url}) · MIT`,
			]
				.filter(Boolean)
				.join("\n\n");
		})
		.join("\n\n---\n\n");
}

/** Specialist entries win in AI prose; explicit legal/electrical contexts retain general senses. */
export function dictionaryEntriesForContext(
	entries: DictionaryEntry[],
	query: string,
	surrounding = "",
): DictionaryEntry[] {
	const isSpecialist = (entry: DictionaryEntry) =>
		["ai-glossary", "ai-engineering"].includes(entry.source);
	const specialist = entries.filter(isSpecialist);
	const general = entries.filter((entry) => !isSpecialist(entry));
	if (!specialist.length) return entries;
	if (excludesAiSense(surrounding)) return general;
	const standaloneTechnical =
		!surrounding &&
		(/^[A-Z][A-Z0-9-]{1,}$/.test(query) ||
			/^(transformer|kv cache)$/i.test(query));
	if (hasAiContext(surrounding) || standaloneTechnical)
		return specialist.map((entry) => ({
			...entry,
			phonetic: entry.phonetic || general[0]?.phonetic || "",
		}));
	return [...general, ...specialist];
}

export function contextualDictionaryResult(
	base: string,
	context: string,
): string {
	return `${base}\n\n---\n\n**${i18n.t("selection.dictionaryContext", { ns: "viewer" })}**\n\n${context.trim()}`;
}
