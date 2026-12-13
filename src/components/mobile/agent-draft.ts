import type { agentStorage } from "./agent-storage";
import { type MobileReaderSource, noteExcerpt } from "./reader-source";

export type AgentDraft = {
	text: string;
	sources: MobileReaderSource[];
};

export const emptyDraft: AgentDraft = { text: "", sources: [] };

export const draftKey = (agentId: string | null, session: string | null) =>
	`draft:${JSON.stringify([agentId, session])}`;

export function isEmptyDraft(draft: AgentDraft) {
	return !draft.text.trim() && !draft.sources.length;
}

export function mergeDraft(
	current: AgentDraft,
	incoming: AgentDraft,
): AgentDraft {
	const sources = [...current.sources];
	for (const source of incoming.sources) {
		if (
			!sources.some(
				(item) =>
					item.path === source.path &&
					item.page === source.page &&
					item.sha256 === source.sha256 &&
					item.text === source.text,
			)
		)
			sources.push(source);
	}
	const text =
		current.text.trim() === incoming.text.trim()
			? current.text
			: [current.text, incoming.text].filter(Boolean).join("\n\n");
	return { text, sources };
}

export function promptWithSources(draft: AgentDraft) {
	return [
		draft.text.trim(),
		...draft.sources.map((source) =>
			[
				source.title,
				source.path,
				noteExcerpt(source.reference, source.text, source.sha256),
				source.truncated && "…",
			]
				.filter(Boolean)
				.join("\n"),
		),
	].join("\n\n");
}

function readDraft(
	storage: ReturnType<typeof agentStorage>,
	key: string,
): AgentDraft {
	const raw = storage.read(key);
	if (!raw) return emptyDraft;
	try {
		const draft = JSON.parse(raw);
		if (
			typeof draft?.text === "string" &&
			Array.isArray(draft.sources) &&
			draft.sources.every(
				(item: MobileReaderSource) =>
					typeof item?.text === "string" &&
					typeof item.path === "string" &&
					typeof item.title === "string" &&
					typeof item.reference === "string",
			)
		)
			return draft;
	} catch {
		// Ignore damaged local state.
	}
	return emptyDraft;
}

// Resolve the draft before a reader request can reach the composer on mount.
export function loadDraft(
	storage: ReturnType<typeof agentStorage>,
	key: string,
	adopt = false,
) {
	const draft = readDraft(storage, key);
	if (adopt && isEmptyDraft(draft)) {
		const unassignedKey = draftKey(null, null);
		const unassigned = readDraft(storage, unassignedKey);
		if (!isEmptyDraft(unassigned))
			return { draft: unassigned, from: unassignedKey };
		const legacy = storage.read("draft");
		if (legacy) return { draft: { text: legacy, sources: [] }, from: "draft" };
	}
	return { draft, from: null };
}
