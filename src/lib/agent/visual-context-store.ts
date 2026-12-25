/**
 * PDF and browser visual drafts for the Agent composer (ephemeral).
 * One bucket per composer session, so the same mark can sit unsent in two
 * sessions without sharing a crop. Not persisted — consumed on submit,
 * independent of the text selection store.
 */

import { createStore } from "zustand/vanilla";

import type { PromptImage } from "@/lib/agent/api";
import type { BrowserVisualDraft } from "@/lib/agent/api-types";
import { boundedBrowserText } from "@/lib/agent/browser-reference";
import type { FormulaPassage } from "@/lib/agent/formula-passage";
import type {
	SelectionContext,
	SelectionRecipient,
} from "@/lib/agent/selection-store";
import { toVaultRelative } from "@/lib/core/path";
import { newTraceId } from "@/lib/pdf-visual/ids";
import type { PdfVisualNormalizedRect } from "@/lib/pdf-visual/types";
import { vaultStore } from "@/lib/vault/store";

export type PdfVisualDraft = {
	/** Missing on historical PDF drafts. */
	kind?: "pdf";
	id: string;
	/** Vault-relative paper path when known. */
	paperPath: string;
	/** Absolute paper path for crop/write helpers at runtime only. */
	paperAbsPath?: string;
	/** 1-based PDF page number. */
	page: number;
	rects: PdfVisualNormalizedRect[];
	comment: string;
	/** Crop used for composer thumbnails and runOnce images. */
	image: PromptImage;
	/** A display formula: labelled and prompted as one. */
	visualKind?: "formula";
	/** Raw text of the whole selection. Anchors the ask pin. */
	quote?: string;
	/** Readable text of that selection, split around the formula. */
	passage?: FormulaPassage;
	/** Paper-scoped source PDF for the Ask card. */
	sourcePdfKey?: string;
};

export type { BrowserVisualDraft } from "@/lib/agent/api-types";

export type VisualDraft = PdfVisualDraft | BrowserVisualDraft;

export function isPdfVisualDraft(draft: VisualDraft): draft is PdfVisualDraft {
	return draft.kind !== "browser";
}

type VisualContextStore = {
	/** `${scopeKey}\\n${sessionId}` of the composer currently on screen. */
	activeKey: string;
	/** Drafts for `activeKey`, in insertion order (legacy PDF API). */
	drafts: VisualDraft[];
	/** Immutable snapshots let every mounted composer subscribe to its own bucket. */
	buckets: ReadonlyMap<string, VisualDraft[]>;
	/** Captures wait for the exact recipient to resolve its composer key. */
	pendingDrafts: ReadonlyMap<string, VisualDraft[]>;
};

const MAX_DRAFTS = 12;
const MAX_COMMENT_CHARS = 2000;
const MAX_QUOTE_CHARS = 4000;
const EMPTY_DRAFTS: VisualDraft[] = [];
const NO_IDS: readonly string[] = [];

/** Mark ids `addVisualDraft` still needs the matching composer to show. */
const pendingByKey = new Map<string, string[]>();

export const visualContextStore = createStore<VisualContextStore>(() => ({
	activeKey: "",
	drafts: EMPTY_DRAFTS,
	buckets: new Map(),
	pendingDrafts: new Map(),
}));

/** Bucket key shared with the composer identity string. */
export function visualDraftSessionKey(
	scopeKey: string | null,
	sessionId: string,
): string {
	return `${scopeKey ?? ""}\n${sessionId}`;
}

export function activeVisualDraftSessionKey(): string {
	return visualContextStore.getState().activeKey;
}

function bucketOf(key: string): VisualDraft[] {
	return visualContextStore.getState().buckets.get(key) ?? EMPTY_DRAFTS;
}

function commitBucket(key: string, drafts: VisualDraft[]): void {
	const next = drafts.length === 0 ? EMPTY_DRAFTS : drafts;
	const state = visualContextStore.getState();
	if (bucketOf(key) === next) return;
	const buckets = new Map(state.buckets);
	if (next === EMPTY_DRAFTS) buckets.delete(key);
	else buckets.set(key, next);
	visualContextStore.setState({
		buckets,
		...(state.activeKey === key ? { drafts: next } : {}),
	});
}

function mergeDrafts(
	base: readonly VisualDraft[],
	incoming: readonly VisualDraft[],
): VisualDraft[] {
	const next = [...base];
	for (const draft of incoming) {
		const index = next.findIndex((item) => item.id === draft.id);
		if (index >= 0) next[index] = draft;
		else next.push(draft);
	}
	return next.slice(-MAX_DRAFTS);
}

function queueVisualInsert(key: string, id: string): void {
	const list = pendingByKey.get(key);
	if (list?.includes(id)) return;
	pendingByKey.set(key, list ? [...list, id] : [id]);
}

function movePending(fromKey: string, toKey: string): void {
	const incoming = pendingByKey.get(fromKey);
	if (!incoming?.length) return;
	const next = [...(pendingByKey.get(toKey) ?? [])];
	for (const id of incoming) {
		if (!next.includes(id)) next.push(id);
	}
	pendingByKey.set(toKey, next);
	pendingByKey.delete(fromKey);
}

/**
 * Drafts added before any composer was mounted live in the unbound bucket.
 * The first real session adopts them.
 */
function absorbUnboundBucket(key: string): void {
	const unbound = bucketOf("");
	movePending("", key);
	if (unbound.length) {
		commitBucket(key, mergeDrafts(bucketOf(key), unbound));
		commitBucket("", EMPTY_DRAFTS);
	}
}

/** Replace one session's unsent visual drafts (cross-window handoff seed). */
export function seedVisualDraftSession(
	key: string,
	drafts: readonly VisualDraft[],
): void {
	commitBucket(
		key,
		drafts.length === 0 ? EMPTY_DRAFTS : [...drafts].slice(-MAX_DRAFTS),
	);
}

/** Show this session's drafts. Other sessions' buckets stay where they are. */
export function activateVisualDraftSession(key: string): void {
	if (key !== "" && visualContextStore.getState().activeKey === "") {
		absorbUnboundBucket(key);
	}
	const drafts = bucketOf(key);
	const state = visualContextStore.getState();
	if (state.activeKey === key && state.drafts === drafts) return;
	visualContextStore.setState({ activeKey: key, drafts });
}

/** Drop one session's unsent crops, usually because its composer was reset. */
export function clearVisualDraftSession(key: string): void {
	pendingByKey.delete(key);
	commitBucket(key, EMPTY_DRAFTS);
}

/**
 * The open composer changed id (draft → runtime session) and took its text
 * with it. Move that session's crops too.
 */
export function rebindVisualDraftSession(
	fromKey: string,
	toKey: string,
	activate = true,
): void {
	if (fromKey !== toKey) {
		const incoming = bucketOf(fromKey);
		movePending(fromKey, toKey);
		if (incoming.length) {
			commitBucket(toKey, mergeDrafts(bucketOf(toKey), incoming));
			commitBucket(fromKey, EMPTY_DRAFTS);
		}
	}
	// Only the default PDF composer owns the legacy active bucket.
	if (activate) activateVisualDraftSession(toKey);
}

function normalizeComment(comment: string): string {
	return comment.trim().slice(0, MAX_COMMENT_CHARS);
}

function resolvePaperPath(sourcePath: string): string {
	return toVaultRelative(vaultStore.getState().vaultPath, sourcePath);
}

export type PdfVisualDraftInput = {
	paperPath: string;
	paperAbsPath?: string;
	page: number;
	rects: PdfVisualNormalizedRect[];
	comment?: string;
	image: PromptImage;
	id?: string;
	visualKind?: "formula";
	quote?: string;
	passage?: FormulaPassage;
	sourcePdfKey?: string;
};

/**
 * Legacy active-session API. New PDF captures should specify a recipient.
 * A draft id is the mark id, so one mark is at most one entry in that session:
 * re-adding refreshes it in place. Another session keeps its own copy.
 */
export function addVisualDraft(input: PdfVisualDraftInput): PdfVisualDraft {
	const draft = createPdfVisualDraft(input);
	insertVisualDraft(draft);
	return draft;
}

function createPdfVisualDraft(input: PdfVisualDraftInput): PdfVisualDraft {
	const draft: PdfVisualDraft = {
		// Existing marks pass their id. Sending uses the crop as prompt context
		// and does not rewrite marks/<id>.json.
		id: input.id ?? newTraceId(),
		paperPath: resolvePaperPath(input.paperPath),
		page: Math.max(1, Math.floor(input.page)),
		rects: input.rects,
		comment: normalizeComment(input.comment ?? ""),
		image: {
			data: input.image.data,
			mimeType: input.image.mimeType || "image/png",
		},
	};
	if (input.paperAbsPath?.trim()) {
		draft.paperAbsPath = input.paperAbsPath.trim();
	}
	if (input.visualKind) draft.visualKind = input.visualKind;
	const quote = input.quote?.trim().slice(0, MAX_QUOTE_CHARS);
	if (quote) draft.quote = quote;
	if (input.passage) {
		const { before, formula, after } = input.passage;
		draft.passage = {
			before: before?.slice(-MAX_QUOTE_CHARS),
			formula: formula.slice(0, MAX_QUOTE_CHARS),
			after: after?.slice(0, MAX_QUOTE_CHARS),
		};
	}
	if (input.sourcePdfKey) draft.sourcePdfKey = input.sourcePdfKey;
	return draft;
}

/**
 * Formula crops that replaced a text selection, as the selections they were.
 * A turn still leaves their ask pin and still names their paper to the Host.
 * Crops from element mode carry no quote and never did either.
 */
export function formulaCropSelections(
	drafts: readonly VisualDraft[],
): (SelectionContext & { page: number })[] {
	return drafts.flatMap((draft) =>
		isPdfVisualDraft(draft) && draft.visualKind === "formula" && draft.quote
			? [
					{
						id: draft.id,
						text: draft.quote,
						sourcePath: draft.paperPath,
						origin: "pdf" as const,
						page: draft.page,
						rects: draft.rects,
						paperAbsPath: draft.paperAbsPath,
						sourcePdfKey: draft.sourcePdfKey,
						pinned: true,
					},
				]
			: [],
	);
}

type BrowserVisualDraftInput = Omit<
	BrowserVisualDraft,
	"id" | "kind" | "comment"
> & {
	id?: string;
	comment?: string;
};

/** Legacy active-session API. New browser captures should specify a recipient. */
export function addBrowserVisualDraft(
	input: BrowserVisualDraftInput,
): BrowserVisualDraft {
	const draft = createBrowserVisualDraft(input);
	insertVisualDraft(draft);
	return draft;
}

function recipientKey(recipient: SelectionRecipient): string {
	return JSON.stringify([recipient.scopeId, recipient.sessionId]);
}

/**
 * Queue a capture for the composer that owns `recipient`. The matching mounted
 * composer claims it, so a crop never lands in whichever session happens to be
 * active — or in the default tab — before the click's tab shows it.
 */
export function queueVisualDraftForRecipient(
	draft: VisualDraft,
	recipient: SelectionRecipient,
): VisualDraft {
	const key = recipientKey(recipient);
	const pendingDrafts = new Map(visualContextStore.getState().pendingDrafts);
	const drafts = pendingDrafts.get(key) ?? [];
	const existing = drafts.findIndex((item) => item.id === draft.id);
	pendingDrafts.set(
		key,
		existing >= 0
			? drafts.map((item, index) => (index === existing ? draft : item))
			: [...drafts, draft].slice(-MAX_DRAFTS),
	);
	visualContextStore.setState({ pendingDrafts });
	return draft;
}

/** Queue without touching any session, including the unbound PDF bucket. */
export function addBrowserVisualDraftForRecipient(
	input: BrowserVisualDraftInput,
	recipient: SelectionRecipient,
): BrowserVisualDraft {
	const draft = createBrowserVisualDraft(input);
	queueVisualDraftForRecipient(draft, recipient);
	return draft;
}

/** Queue a PDF crop for the composer that owns `recipient`. */
export function addVisualDraftForRecipient(
	input: PdfVisualDraftInput,
	recipient: SelectionRecipient,
): PdfVisualDraft {
	const draft = createPdfVisualDraft(input);
	queueVisualDraftForRecipient(draft, recipient);
	return draft;
}

export function pendingVisualDrafts(
	recipient: SelectionRecipient,
): VisualDraft[] {
	return (
		visualContextStore.getState().pendingDrafts.get(recipientKey(recipient)) ??
		[]
	);
}

export function acknowledgeVisualDrafts(
	recipient: SelectionRecipient,
	sent: VisualDraft[],
) {
	const key = recipientKey(recipient);
	const pendingDrafts = new Map(visualContextStore.getState().pendingDrafts);
	const remaining = pendingVisualDrafts(recipient).filter(
		(item) => !sent.includes(item),
	);
	if (remaining.length) pendingDrafts.set(key, remaining);
	else pendingDrafts.delete(key);
	visualContextStore.setState({ pendingDrafts });
}

/** Transfer only this recipient's pending captures to the composer. */
export function takePendingVisualDrafts(
	recipient: SelectionRecipient,
): VisualDraft[] {
	const key = recipientKey(recipient);
	const state = visualContextStore.getState();
	const drafts = state.pendingDrafts.get(key);
	if (!drafts?.length) return [];
	const pendingDrafts = new Map(state.pendingDrafts);
	pendingDrafts.delete(key);
	visualContextStore.setState({ pendingDrafts });
	return drafts;
}

/** The matching mounted composer supplies its real, vault/agent-scoped key. */
export function claimVisualDraftsForRecipient(
	recipient: SelectionRecipient,
	sessionKey: string,
): void {
	for (const draft of takePendingVisualDrafts(recipient)) {
		insertVisualDraft(draft, sessionKey);
	}
}

function createBrowserVisualDraft(
	input: BrowserVisualDraftInput,
): BrowserVisualDraft {
	const url = input.source.url.trim();
	// Host sanitizes page captures. Reject unsafe URLs locally too; never turn
	// one into a made-up PDF path or a different web source.
	const parsed = new URL(url);
	if (
		!/^https?:$/.test(parsed.protocol) ||
		!parsed.hostname ||
		parsed.username ||
		parsed.password ||
		/\s/.test(url)
	) {
		throw new Error("Browser annotation requires an HTTP(S) source URL.");
	}
	const singleLine = (value: string, limit: number) =>
		boundedBrowserText(value, limit).replace(/\s+/g, " ");
	const draft: BrowserVisualDraft = {
		kind: "browser",
		id: input.id ?? newTraceId(),
		comment: boundedBrowserText(input.comment ?? "", MAX_COMMENT_CHARS),
		image: {
			data: input.image.data,
			mimeType: input.image.mimeType || "image/png",
		},
		source: {
			url,
			title: singleLine(input.source.title, 512),
			capturedAt: singleLine(input.source.capturedAt, 64),
			mode: input.source.mode,
			text: boundedBrowserText(input.source.text, 12000),
			...(input.source.selector
				? { selector: singleLine(input.source.selector, 512) }
				: {}),
			rect: { ...input.source.rect },
			viewport: { ...input.source.viewport },
		},
	};
	return draft;
}

function insertVisualDraft(
	draft: VisualDraft,
	key = visualContextStore.getState().activeKey,
): void {
	const drafts = bucketOf(key);
	const existing = drafts.findIndex((item) => item.id === draft.id);
	queueVisualInsert(key, draft.id);
	commitBucket(
		key,
		existing >= 0
			? drafts.map((item, index) => (index === existing ? draft : item))
			: [...drafts, draft].slice(-MAX_DRAFTS),
	);
}

/** Update a session's draft comment; defaults to the legacy active session. */
export function updateVisualDraftComment(
	id: string,
	comment: string,
	key = visualContextStore.getState().activeKey,
): boolean {
	const drafts = bucketOf(key);
	const index = drafts.findIndex((item) => item.id === id);
	if (index < 0) return false;
	const next = [...drafts];
	next[index] = {
		...next[index],
		comment:
			next[index].kind === "browser"
				? boundedBrowserText(comment, MAX_COMMENT_CHARS)
				: normalizeComment(comment),
	};
	commitBucket(key, next);
	return true;
}

/** Remove one session's draft; defaults to the legacy active session. */
export function removeVisualDraft(
	id: string,
	key = visualContextStore.getState().activeKey,
): void {
	const drafts = bucketOf(key);
	if (!drafts.some((item) => item.id === id)) return;
	commitBucket(
		key,
		drafts.filter((item) => item.id !== id),
	);
}

/** Session drafts in insertion order; defaults to the legacy active session. */
export function currentVisualDrafts(
	sessionKey = visualContextStore.getState().activeKey,
): VisualDraft[] {
	return bucketOf(sessionKey);
}

/** Drafts stored for one session, whether or not it is on screen. */
export function visualDraftsForSession(sessionKey: string): VisualDraft[] {
	return bucketOf(sessionKey);
}

/** Ids from `addVisualDraft` that this session's composer still needs to show. */
export function pendingVisualInsertIds(
	sessionKey = visualContextStore.getState().activeKey,
): readonly string[] {
	return pendingByKey.get(sessionKey) ?? NO_IDS;
}

/**
 * Drop requests that are already in the composer text, or whose draft is gone.
 * Requests still waiting to be inserted stay queued for that session.
 */
export function forgetVisualInsertRequests(
	sessionKey: string,
	textIds: readonly string[],
	storeIds: readonly string[],
): void {
	const list = pendingByKey.get(sessionKey);
	if (!list) return;
	const inText = new Set(textIds);
	const inStore = new Set(storeIds);
	const next = list.filter((id) => inStore.has(id) && !inText.has(id));
	if (next.length === 0) pendingByKey.delete(sessionKey);
	else pendingByKey.set(sessionKey, next);
}

/** Snapshot and clear the active session — a submitted turn consumes its drafts. */
export function consumeVisualDrafts(): VisualDraft[] {
	const key = visualContextStore.getState().activeKey;
	pendingByKey.delete(key);
	const all = bucketOf(key);
	if (all.length) commitBucket(key, EMPTY_DRAFTS);
	return all;
}

/**
 * Remove these ids from one session and return them in `ids` order.
 * Defaults to the active session. Other sessions keep their own copies.
 */
export function takeVisualDrafts(
	ids: readonly string[],
	sessionKey = visualContextStore.getState().activeKey,
): VisualDraft[] {
	if (ids.length === 0) return [];
	const drafts = bucketOf(sessionKey);
	const byId = new Map(drafts.map((draft) => [draft.id, draft]));
	const taken: VisualDraft[] = [];
	const remove = new Set<string>();
	for (const id of ids) {
		if (remove.has(id)) continue;
		const draft = byId.get(id);
		if (!draft) continue;
		taken.push(draft);
		remove.add(id);
	}
	if (remove.size === 0) return [];
	const pending = pendingByKey.get(sessionKey);
	if (pending) {
		const next = pending.filter((id) => !remove.has(id));
		if (next.length === 0) pendingByKey.delete(sessionKey);
		else pendingByKey.set(sessionKey, next);
	}
	commitBucket(
		sessionKey,
		drafts.filter((draft) => !remove.has(draft.id)),
	);
	return taken;
}

/** Drop every session's drafts without consuming. */
export function clearVisualDrafts(): void {
	pendingByKey.clear();
	visualContextStore.setState({
		drafts: EMPTY_DRAFTS,
		buckets: new Map(),
		pendingDrafts: new Map(),
	});
}

/**
 * Group drafts by paperPath for per-paper trace writes that still share
 * one Agent session.
 */
export function groupVisualDraftsByPaper(
	drafts: readonly VisualDraft[],
): Map<string, PdfVisualDraft[]> {
	const groups = new Map<string, PdfVisualDraft[]>();
	for (const draft of drafts) {
		if (!isPdfVisualDraft(draft)) continue;
		const key = draft.paperPath || draft.paperAbsPath || "";
		const list = groups.get(key) ?? [];
		list.push(draft);
		groups.set(key, list);
	}
	return groups;
}
