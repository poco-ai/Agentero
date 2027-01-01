/**
 * Data for the composer "+" menu: the same targets `@` / `$` / `/` accept,
 * grouped so they can be picked without remembering trigger characters.
 */

import type { AgentSkill } from "@/lib/agent/api";
import { normalizeContextPath } from "@/lib/agent/context-path-icon";
import { mentionCandidateLabel } from "@/lib/agent/mention";
import {
	isPlazaMentionPath,
	type PlazaMentionEntry,
} from "@/lib/agent/plaza-mention";
import type { AcpCommand } from "@/lib/agent/slash-commands";

export const COMPOSER_ADD_SECTIONS = [
	"papers",
	"files",
	"arxiv",
	"skills",
	"commands",
] as const;

export type ComposerAddSection = (typeof COMPOSER_ADD_SECTIONS)[number];

export const COMPOSER_ADD_BUILTIN_IDS = [
	"image",
	"importPdf",
	...COMPOSER_ADD_SECTIONS,
] as const;

export type ComposerAddBuiltinId = (typeof COMPOSER_ADD_BUILTIN_IDS)[number];

const COMPOSER_ADD_SECTION_SET = new Set<string>(COMPOSER_ADD_SECTIONS);
const COMPOSER_ADD_BUILTIN_ID_SET = new Set<string>(COMPOSER_ADD_BUILTIN_IDS);

export function isComposerAddSection(
	value: unknown,
): value is ComposerAddSection {
	return typeof value === "string" && COMPOSER_ADD_SECTION_SET.has(value);
}

export function isComposerAddBuiltinId(
	value: unknown,
): value is ComposerAddBuiltinId {
	return typeof value === "string" && COMPOSER_ADD_BUILTIN_ID_SET.has(value);
}

export type ComposerAddPathItem = {
	path: string;
	label: string;
	hint: string | null;
	attached: boolean;
	searchText: string;
};

export type ComposerAddSkillItem = {
	skill: AgentSkill;
	label: string;
	hint: string | null;
	attached: boolean;
	searchText: string;
};

export type ComposerAddCommandItem = {
	command: AcpCommand;
	prefix: string;
	hint: string | null;
	searchText: string;
};

export type ComposerAddMenuData = {
	papers: ComposerAddPathItem[];
	files: ComposerAddPathItem[];
	arxiv: ComposerAddPathItem[];
	skills: ComposerAddSkillItem[];
	commands: ComposerAddCommandItem[];
};

function canSearch(...parts: Array<string | null | undefined>): string {
	return parts.filter(Boolean).join(" ").toLocaleLowerCase();
}

/**
 * Shared across every comparison: `localeCompare` with options resolves a new
 * collator per call, which dominates the sort in a Vault with many files.
 */
const labelCollator = new Intl.Collator(undefined, { sensitivity: "base" });

function compareByLabel(a: { label: string }, b: { label: string }): number {
	return labelCollator.compare(a.label, b.label);
}

/** Path items use the label as the title and the path as the disambiguating hint. */
function pathItem(options: {
	path: string;
	labelForPath: (path: string) => string;
	attached: ReadonlySet<string>;
}): ComposerAddPathItem | null {
	const path = normalizeContextPath(options.path);
	if (!path) return null;
	const label = options.labelForPath(path).trim() || path;
	return {
		path,
		label,
		hint: label === path ? null : path,
		attached: options.attached.has(path),
		searchText: canSearch(label, path),
	};
}

export function buildComposerAddMenuData(options: {
	mentionCandidates: readonly string[];
	paperPathSet: ReadonlySet<string>;
	labelForPath: (path: string) => string;
	attachedPaths?: readonly string[];
	recentPaths?: readonly string[];
	plazaEntries?: readonly PlazaMentionEntry[];
	skills?: readonly AgentSkill[];
	commands?: readonly AcpCommand[];
	selectedSkillIds?: readonly string[];
}): ComposerAddMenuData {
	// Only explicit mention chips count as attached. The focused paper is
	// auto-attached as the current-file chip but stays selectable here, the
	// same rule the `@` menu uses.
	const attached = new Set(
		(options.attachedPaths ?? []).map(normalizeContextPath).filter(Boolean),
	);
	const recentRank = new Map(
		(options.recentPaths ?? [])
			.map(normalizeContextPath)
			.filter(Boolean)
			.map((path, index) => [path, index]),
	);
	const ranked = (a: ComposerAddPathItem, b: ComposerAddPathItem) => {
		const ar = recentRank.get(a.path);
		const br = recentRank.get(b.path);
		if (ar !== undefined || br !== undefined) {
			return (ar ?? Number.MAX_SAFE_INTEGER) - (br ?? Number.MAX_SAFE_INTEGER);
		}
		return compareByLabel(a, b);
	};

	const papers: ComposerAddPathItem[] = [];
	const files: ComposerAddPathItem[] = [];
	const labelForCandidate = (path: string) =>
		mentionCandidateLabel(path, options.paperPathSet, options.labelForPath);
	for (const candidate of options.mentionCandidates) {
		const path = normalizeContextPath(candidate);
		if (!path || isPlazaMentionPath(path)) continue;
		const item = pathItem({
			path,
			labelForPath: labelForCandidate,
			attached,
		});
		if (!item) continue;
		if (options.paperPathSet.has(path)) papers.push(item);
		else files.push(item);
	}
	papers.sort(ranked);
	files.sort(ranked);

	const arxiv: ComposerAddPathItem[] = [];
	for (const entry of options.plazaEntries ?? []) {
		const path = normalizeContextPath(entry.path);
		if (!path) continue;
		const title = entry.title.trim() || path;
		arxiv.push({
			path,
			label: title,
			hint: entry.sourceLabel || null,
			attached: attached.has(path),
			searchText: canSearch(title, entry.sourceLabel, path),
		});
	}

	const selectedSkills = new Set(options.selectedSkillIds ?? []);
	const skills = [...(options.skills ?? [])]
		.map((skill) => ({
			skill,
			label: skill.name,
			hint: skill.description || null,
			attached: selectedSkills.has(skill.id),
			searchText: canSearch(skill.name, skill.id, skill.description),
		}))
		.sort(compareByLabel);

	const commands = [...(options.commands ?? [])]
		.map((command) => ({
			command,
			prefix: command.prefix,
			hint: command.description || command.inputHint || null,
			searchText: canSearch(
				command.name,
				command.title,
				command.description,
				command.inputHint,
			),
		}))
		.sort((a, b) => labelCollator.compare(a.command.title, b.command.title));

	return { papers, files, arxiv, skills, commands };
}

/** Case-insensitive substring filter shared by every section list. */
export function filterComposerAddMenuItems<T extends { searchText: string }>(
	items: readonly T[],
	query: string,
): T[] {
	let normalized = query.trim().toLocaleLowerCase();
	// A leading trigger character is muscle memory from `@` / `$` / `/`.
	normalized = normalized.replace(/^[@$/]+/, "");
	if (!normalized) return [...items];
	return items.filter((item) => item.searchText.includes(normalized));
}
