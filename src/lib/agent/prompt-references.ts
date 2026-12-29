/**
 * Model-input expansion for composer inline tokens (`{{m:...}}`, `{{s:...}}`,
 * `{{c:...}}`, `{{sel:...}}`, `{{vis:...}}`).
 *
 * Keeps draft markup, UI display text, and model prompt text distinct:
 * - `@` mentions (vault files/papers/dirs and plaza entries) stay in place as `[Source N]`
 * - local skills stay in place as `[Skill: name]` (Host handles actual activation)
 * - selections and visual crops stay in place as `[Annotation N]`
 * - ACP commands preserve their canonical leading prefix without stripping trailing tokens
 */

import type { TFunction } from "i18next";
import { planAnnotationRefs } from "@/lib/agent/annotation-prompt";
import {
	commandInvocationLabel,
	decodeCommandTokenPayload,
	decodeImageTokenPayload,
	decodeMentionTokenPayload,
	decodeSelectionTokenPayload,
	decodeSkillTokenPayload,
	decodeVisualTokenPayload,
	displaySkillName,
	extractImageIds,
	stripInlineTokens,
} from "@/lib/agent/composer-inline-tokens";
import {
	isPlazaMentionPath,
	plazaMentionPromptBlock,
} from "@/lib/agent/plaza-mention";
import { selectionAnnotationBody } from "@/lib/agent/selection-prompt";
import {
	type AcpCommand,
	acpCommandInvocation,
	normalizeAcpCommandName,
} from "@/lib/agent/slash-commands";

const ANY_INLINE_TOKEN_RE = /\{\{(m|s|c|sel|vis|img):([^}]+)\}\}/g;
const MENTION_TOKEN_RE = /\{\{m:([^}]+)\}\}/g;
const LEADING_COMMAND_TOKEN_RE =
	/^\{\{c:([^}]+)\}\}(?:([\s\u200B][\s\S]*)|(\{\{[\s\S]*)|)$/;
const LEADING_LITERAL_COMMAND_RE = /^([/$])([^\s{]+)([\s\S]*)$/;

export type SourceRef = {
	n: number;
	path: string;
	isPlaza: boolean;
};

/** First occurrence of each inline `@` mention path in document order. */
export function planSourceRefs(text: string): SourceRef[] {
	const refs: SourceRef[] = [];
	const seen = new Set<string>();
	let next = 1;
	for (const match of text.matchAll(MENTION_TOKEN_RE)) {
		const path = decodeMentionTokenPayload(match[1] ?? "").trim();
		if (!path || seen.has(path)) continue;
		seen.add(path);
		refs.push({ n: next, path, isPlaza: isPlazaMentionPath(path) });
		next += 1;
	}
	return refs;
}

/** Map each inline mention path to its 1-based `[Source N]` ordinal. */
export function sourceRefNumberMap(
	refs: readonly SourceRef[],
): Map<string, number> {
	return new Map(refs.map((ref) => [ref.path, ref.n]));
}

/** Neutral inline marker for a local skill (actual activation is owned by the Host). */
export function formatInlineSkillMarker(skillId: string): string {
	const name = displaySkillName(skillId) || skillId.trim();
	return name ? `[Skill: ${name}]` : "";
}

function normalizePromptSpacing(text: string): string {
	// Preserve code indentation, literal spaces and Markdown line breaks.
	return text.replace(/\u200B/g, "").trim();
}

/**
 * Draft → model input prose with every inline reference preserved in place:
 * - `{{m:...}}` → `[Source N]`
 * - `{{s:...}}` → `[Skill: name]`
 * - `{{c:...}}` → `/command` or `$command`
 * - `{{sel:...}}` / `{{vis:...}}` → `[Annotation N]`
 */
export function proseWithPromptMarkers(
	text: string,
	options?: {
		sourceNumbers?: ReadonlyMap<string, number>;
	},
): string {
	const sourceNumbers =
		options?.sourceNumbers ?? sourceRefNumberMap(planSourceRefs(text));
	const selectionN = new Map<string, number>();
	const visualN = new Map<string, number>();
	for (const ref of planAnnotationRefs(text)) {
		if (ref.kind === "selection") selectionN.set(ref.selection.id, ref.n);
		else visualN.set(ref.id, ref.n);
	}
	const imageN = new Map<string, number>();
	extractImageIds(text).forEach((id, index) => {
		imageN.set(id, index + 1);
	});
	const expanded = text.replace(
		ANY_INLINE_TOKEN_RE,
		(_token, kind: string, payload: string) => {
			if (kind === "m") {
				const path = decodeMentionTokenPayload(payload).trim();
				const n = path ? sourceNumbers.get(path) : undefined;
				return n ? `[Source ${n}]` : "";
			}
			if (kind === "s") {
				return formatInlineSkillMarker(decodeSkillTokenPayload(payload));
			}
			if (kind === "c") {
				return commandInvocationLabel(decodeCommandTokenPayload(payload));
			}
			if (kind === "sel") {
				const selection = decodeSelectionTokenPayload(payload);
				const n = selection ? selectionN.get(selection.id) : undefined;
				return n ? `[Annotation ${n}]` : "";
			}
			if (kind === "vis") {
				const id = decodeVisualTokenPayload(payload).trim();
				const n = id ? visualN.get(id) : undefined;
				return n ? `[Annotation ${n}]` : "";
			}
			if (kind === "img") {
				const id = decodeImageTokenPayload(payload).trim();
				const n = id ? imageN.get(id) : undefined;
				return n ? `[Image ${n}]` : "";
			}
			return "";
		},
	);
	return normalizePromptSpacing(expanded);
}

export type AcpCommandDraftMatch = {
	command: AcpCommand;
	/** Canonical leading invocation followed by raw trailing draft (preserving inline tokens). */
	rawText: string;
	/** Plain display text with inline tokens stripped. */
	displayText: string;
};

/**
 * Match a composer draft against the agent's advertised ACP commands without
 * stripping trailing inline reference tokens (`@`, `$`, selections, visuals).
 */
export function matchAcpCommandDraft(
	commands: AcpCommand[],
	textRaw: string,
): AcpCommandDraftMatch | null {
	const trimmedStart = textRaw.replace(/^[\s\u200B]+/, "");
	if (!trimmedStart) return null;

	let rawName = "";
	let rest = "";
	const tokenMatch = LEADING_COMMAND_TOKEN_RE.exec(trimmedStart);
	if (tokenMatch) {
		rawName = decodeCommandTokenPayload(tokenMatch[1] ?? "");
		rest = tokenMatch[2] ?? tokenMatch[3] ?? "";
	} else {
		const literalMatch = LEADING_LITERAL_COMMAND_RE.exec(trimmedStart);
		if (!literalMatch) return null;
		rawName = literalMatch[2] ?? "";
		rest = literalMatch[3] ?? "";
		if (rest !== "" && !/^[\s\u200B]/.test(rest) && !rest.startsWith("{{")) {
			return null;
		}
	}

	const name = normalizeAcpCommandName(rawName);
	if (!name) return null;
	const command = commands.find((candidate) => candidate.name === name);
	if (!command) return null;

	const separator = rest.startsWith("{{") ? " " : "";
	const rawText = `${acpCommandInvocation(command)}${separator}${rest}`;
	return {
		command,
		rawText,
		displayText: stripInlineTokens(rawText).trim(),
	};
}

export type LeadingSlashCommandMatch =
	| { matched: true; restRaw: string }
	| { matched: false };

/**
 * Match a leading built-in slash command (e.g. `/fork`, `/swarm`) in raw
 * composer markup, returning the trailing raw markup with all chips preserved.
 */
export function extractLeadingSlashCommand(
	textRaw: string,
	commandName: string,
): LeadingSlashCommandMatch {
	const trimmedStart = textRaw.replace(/^[\s\u200B]+/, "");
	if (!trimmedStart) return { matched: false };

	const target = normalizeAcpCommandName(commandName).toLowerCase();
	if (!target) return { matched: false };

	const tokenMatch = LEADING_COMMAND_TOKEN_RE.exec(trimmedStart);
	if (tokenMatch) {
		const invocation = commandInvocationLabel(
			decodeCommandTokenPayload(tokenMatch[1] ?? ""),
		);
		if (
			invocation.startsWith("/") &&
			normalizeAcpCommandName(invocation).toLowerCase() === target
		) {
			const rest = tokenMatch[2] ?? tokenMatch[3] ?? "";
			return { matched: true, restRaw: rest.trim() };
		}
		return { matched: false };
	}

	const literalMatch = LEADING_LITERAL_COMMAND_RE.exec(trimmedStart);
	if (
		literalMatch &&
		literalMatch[1] === "/" &&
		normalizeAcpCommandName(literalMatch[2] ?? "").toLowerCase() === target
	) {
		const rest = literalMatch[3] ?? "";
		if (rest === "" || /^[\s\u200B]/.test(rest) || rest.startsWith("{{")) {
			return { matched: true, restRaw: rest.trim() };
		}
	}
	return { matched: false };
}

/**
 * Format raw composer text for `/swarm <goal>` and Swarm follow-up messages.
 *
 * Swarm messages are posted directly onto the shared board without a Host
 * `ContextRequest`, so vault mentions expand in place to their exact
 * Vault-relative path (`` `path` ``), while plaza entries and selections use
 * numbered markers with trailing context blocks.
 */
export function formatSwarmInput(
	textRaw: string,
	t: TFunction<"agent", undefined>,
): string {
	const plazaRefs = planSourceRefs(textRaw).filter((ref) => ref.isPlaza);
	const plazaSourceNumbers = new Map<string, number>();
	plazaRefs.forEach((ref, index) => {
		plazaSourceNumbers.set(ref.path, index + 1);
	});

	const annotationRefs = planAnnotationRefs(textRaw);
	const selectionN = new Map<string, number>();
	const visualN = new Map<string, number>();
	for (const ref of annotationRefs) {
		if (ref.kind === "selection") selectionN.set(ref.selection.id, ref.n);
		else visualN.set(ref.id, ref.n);
	}
	const imageN = new Map<string, number>();
	extractImageIds(textRaw).forEach((id, index) => {
		imageN.set(id, index + 1);
	});

	const body = normalizePromptSpacing(
		textRaw.replace(
			ANY_INLINE_TOKEN_RE,
			(_token, kind: string, payload: string) => {
				if (kind === "m") {
					const path = decodeMentionTokenPayload(payload).trim();
					if (!path) return "";
					if (isPlazaMentionPath(path)) {
						const n = plazaSourceNumbers.get(path);
						return n ? `[Source ${n}]` : path;
					}
					return `\`${path}\``;
				}
				if (kind === "s") {
					return formatInlineSkillMarker(decodeSkillTokenPayload(payload));
				}
				if (kind === "c") {
					return commandInvocationLabel(decodeCommandTokenPayload(payload));
				}
				if (kind === "sel") {
					const selection = decodeSelectionTokenPayload(payload);
					const n = selection ? selectionN.get(selection.id) : undefined;
					return n ? `[Annotation ${n}]` : "";
				}
				if (kind === "vis") {
					const id = decodeVisualTokenPayload(payload).trim();
					const n = id ? visualN.get(id) : undefined;
					return n ? `[Annotation ${n}]` : "";
				}
				if (kind === "img") {
					const id = decodeImageTokenPayload(payload).trim();
					const n = id ? imageN.get(id) : undefined;
					return n ? `[Image ${n}]` : "";
				}
				return "";
			},
		),
	);

	const blocks: string[] = [];
	if (body) blocks.push(body);
	if (plazaRefs.length > 0) {
		const plazaBlock = plazaMentionPromptBlock({
			plazaPaths: plazaRefs.map((ref) => ref.path),
			sourceNumbers: plazaSourceNumbers,
			t,
		});
		if (plazaBlock) blocks.push(plazaBlock);
	}
	const selectionSections = annotationRefs.flatMap((ref) =>
		ref.kind === "selection"
			? [`## Annotation ${ref.n}\n${selectionAnnotationBody(ref.selection)}`]
			: [],
	);
	if (selectionSections.length > 0) {
		blocks.push(selectionSections.join("\n\n"));
	}
	return blocks.join("\n\n");
}
