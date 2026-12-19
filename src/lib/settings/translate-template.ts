const PLACEHOLDER_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** Names of `{{…}}` tokens that are not targetLang / sourceLang / text. */
export function unknownTranslatePlaceholders(template: string): string[] {
	const unknown: string[] = [];
	const seen = new Set<string>();
	for (const match of template.matchAll(PLACEHOLDER_RE)) {
		const name = match[1]?.trim() ?? "";
		if (!name || seen.has(name)) continue;
		if (name === "targetLang" || name === "sourceLang" || name === "text") {
			continue;
		}
		seen.add(name);
		unknown.push(name);
	}
	return unknown;
}

/** Drop `{{…}}` tokens other than the three recognized placeholders. */
export function stripUnknownTranslatePlaceholders(template: string): string {
	return template.replace(PLACEHOLDER_RE, (full, raw: string) => {
		const name = raw.trim();
		if (name === "targetLang" || name === "sourceLang" || name === "text") {
			return full;
		}
		return "";
	});
}

/** True when the template has a `{{text}}` placeholder (inner space allowed). */
export function translateTemplateHasText(template: string): boolean {
	return /\{\{\s*text\s*\}\}/.test(template);
}

/**
 * Replace every `{{text}}` with `text`. A function replacement so `$` in the
 * source is not treated as a replacement pattern.
 */
export function fillTranslateTextPlaceholder(
	template: string,
	text: string,
): string {
	return template.replace(/\{\{\s*text\s*\}\}/g, () => text);
}

export type TranslateTemplateIssue =
	| { kind: "unknown"; names: string[] }
	| { kind: "missingText" };

/** System box: unknown placeholders fail. Empty is the built-in style. */
export function translateSystemTemplateIssue(
	template: string,
): TranslateTemplateIssue | null {
	const names = unknownTranslatePlaceholders(template);
	if (names.length > 0) return { kind: "unknown", names };
	return null;
}

/**
 * User box: empty keeps the quoted source. A non-empty template must include
 * `{{text}}` and only the known placeholders.
 */
export function translateUserTemplateIssue(
	template: string,
): TranslateTemplateIssue | null {
	const trimmed = template.trim();
	if (!trimmed) return null;
	const names = unknownTranslatePlaceholders(trimmed);
	if (names.length > 0) return { kind: "unknown", names };
	if (!translateTemplateHasText(trimmed)) return { kind: "missingText" };
	return null;
}
