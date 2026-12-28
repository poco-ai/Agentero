import {
	planAnnotationRefs,
	proseWithAnnotationMarkers,
} from "@/lib/agent/annotation-prompt";
import type { ChatLine } from "@/lib/agent/chat-state";
import {
	extractSkillIds,
	hasTranscriptChips,
	stripInlineTokens,
} from "@/lib/agent/composer-inline-tokens";
import { proseWithPromptMarkers } from "@/lib/agent/prompt-references";
import {
	type SessionTurnMarkup,
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";

export function normalizeTurnPlainForMatch(text: string): string {
	return text
		.replace(/\u200B/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function expectedReloadPlainFromMarkup(markup: string): string {
	return normalizeTurnPlainForMatch(proseWithPromptMarkers(markup));
}

/** Legacy pre-fix plain format (mentions/skills stripped) for older ACP sessions. */
function legacyReloadPlainFromMarkup(markup: string): string {
	const prose =
		planAnnotationRefs(markup).length > 0
			? proseWithAnnotationMarkers(markup)
			: stripInlineTokens(markup);
	return normalizeTurnPlainForMatch(prose);
}

/** Capture chip-bearing user turns indexed by visible user turn order. */
export function extractSessionTurnMarkups(
	lines: readonly ChatLine[],
): SessionTurnMarkup[] {
	const out: SessionTurnMarkup[] = [];
	let userIndex = 0;
	for (const line of lines) {
		if (line.kind !== "user") continue;
		const hasChips = Boolean(line.markup && hasTranscriptChips(line.markup));
		const visible =
			normalizeTurnPlainForMatch(line.text).length > 0 ||
			hasChips ||
			Boolean(line.visualAnnotations?.length) ||
			Boolean(line.images?.length);
		if (!visible) continue;
		if (hasChips && line.markup) {
			out.push({
				userIndex,
				plain: expectedReloadPlainFromMarkup(line.markup),
				markup: line.markup,
			});
		}
		userIndex += 1;
	}
	return out;
}

/** Save chip-bearing user turns under the durable provider session when available. */
export function persistSessionTurnMarkups(
	agentId: string,
	durableId: string | null | undefined,
	lines: readonly ChatLine[],
): void {
	const sid = durableId?.trim();
	if (!sid) return;
	const markups = extractSessionTurnMarkups(lines);
	if (markups.length > 0) {
		sessionMetaStore
			.getState()
			.setSessionTurnMarkups(sessionMetaKey(agentId, sid), markups);
	}
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripLeadingSkillActivation(
	reloadedPlain: string,
	skillIds: readonly string[],
): string {
	let candidate = reloadedPlain;
	let changed = true;
	while (changed) {
		changed = false;
		for (const id of skillIds) {
			const cleanId = id.trim();
			if (!cleanId) continue;
			const pattern = new RegExp(
				`^(?:\\$|\\/)${escapeRegExp(cleanId)}(?:\\s+|$)`,
			);
			const next = candidate.replace(pattern, "").trim();
			if (next !== candidate) {
				candidate = next;
				changed = true;
			}
		}
	}
	return normalizeTurnPlainForMatch(candidate);
}

function matchesReloadedPlain(
	reloadedPlain: string,
	entry: SessionTurnMarkup,
): boolean {
	const candidates = new Set<string>([
		entry.plain,
		expectedReloadPlainFromMarkup(entry.markup),
		legacyReloadPlainFromMarkup(entry.markup),
	]);
	if (candidates.has(reloadedPlain)) return true;
	const skillIds = extractSkillIds(entry.markup);
	if (skillIds.length === 0) return false;
	return candidates.has(stripLeadingSkillActivation(reloadedPlain, skillIds));
}

/** Match a reloaded user line back to its saved composer markup without double-consuming. */
export function matchSavedTurnMarkup(
	userIndex: number,
	reloadedPlain: string,
	saved: readonly SessionTurnMarkup[],
	used: Set<number>,
	hasCommandContext = false,
): string | undefined {
	for (let i = 0; i < saved.length; i += 1) {
		if (used.has(i)) continue;
		const entry = saved[i];
		if (!entry || entry.userIndex !== userIndex) continue;
		// Codex replays /review as its arguments plus the attached context.
		// Only restore the consumed prefix at this exact turn, never across turns.
		if (
			matchesReloadedPlain(reloadedPlain, entry) ||
			(hasCommandContext && entry.plain === `/review ${reloadedPlain}`)
		) {
			used.add(i);
			return entry.markup;
		}
	}
	for (let i = 0; i < saved.length; i += 1) {
		if (used.has(i)) continue;
		const entry = saved[i];
		if (!entry) continue;
		if (matchesReloadedPlain(reloadedPlain, entry)) {
			used.add(i);
			return entry.markup;
		}
	}
	return undefined;
}
