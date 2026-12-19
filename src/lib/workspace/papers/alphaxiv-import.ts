/**
 * Map a selected AlphaXiv library slice onto the magic-wand import pipeline.
 * Authenticated listing stays in the host; this module only sees arXiv ids
 * and public PDF URLs.
 */

import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import {
	type AlphaXivBatchPaper,
	type AlphaXivImportPlanItem,
	type AlphaXivItemOutcome,
	arxivMatchKey,
	classifyAlphaXivBatch,
	classifyAlphaXivToken,
	mergeFolderTags,
	outcomeFromPaper,
	sameTags,
} from "@/lib/paper/alphaxiv-import";
import { enqueueLookup, enqueueLookupBatch } from "@/lib/paper/import-actions";
import { libraryStore } from "@/lib/paper/library-store";
import { loadPaperMetadata } from "@/lib/paper/load-meta";
import type { LookupBatchAddResult } from "@/lib/paper/lookup";
import { joinVaultPath } from "@/lib/vault";
import { getVaultPath } from "@/lib/vault/store";
import { paperTagsChange } from "@/lib/workspace/papers/actions";
import { importAlphaXivNotes } from "@/lib/workspace/papers/alphaxiv-notes";
import type { AlphaXivNotesSummary } from "@/lib/workspace/papers/alphaxiv-notes-plan";

export type AlphaXivImportSummary = {
	imported: number;
	skippedExisting: number;
	failed: number;
	failures: { title: string; message: string }[];
	/** Absolute folder of the first newly created paper, when there is one. */
	revealDir: string | null;
	notes?: AlphaXivNotesSummary & {
		failures: { title: string; message: string }[];
	};
};

function absolutePaperDir(
	vaultPath: string,
	paper: AlphaXivBatchPaper | undefined,
): string {
	if (!paper) return "";
	const dir = paper.paperDir.trim();
	if (dir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(dir)) return dir;
	const rel = paper.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	return rel ? joinVaultPath(vaultPath, rel) : dir;
}

async function applyFolderTags(
	vaultPath: string,
	paper: AlphaXivBatchPaper | undefined,
	arxivId: string,
	folderNames: readonly string[],
): Promise<void> {
	if (folderNames.length === 0) return;
	let meta = paper
		? await loadPaperMetadata(absolutePaperDir(vaultPath, paper), vaultPath)
		: null;
	if (!matchesVault(getVaultPath(), vaultPath)) return;
	if (!meta) {
		const key = arxivMatchKey(arxivId);
		meta =
			libraryStore
				.getState()
				.papers.find((row) => arxivMatchKey(row.arxiv_id) === key) ?? null;
	}
	if (!meta?.path) return;
	const next = mergeFolderTags(meta.tags ?? [], folderNames);
	if (sameTags(meta.tags ?? [], next)) return;
	await paperTagsChange(meta, next);
}

async function upgradeUnmatched(
	vaultPath: string,
	outcomes: Map<string, AlphaXivItemOutcome>,
	unmatched: readonly AlphaXivBatchPaper[],
): Promise<void> {
	for (const paper of unmatched) {
		const meta = await loadPaperMetadata(
			absolutePaperDir(vaultPath, paper),
			vaultPath,
		);
		const key = arxivMatchKey(meta?.arxiv_id);
		if (!key) continue;
		const current = outcomes.get(key);
		if (current?.kind !== "failed") continue;
		outcomes.set(key, outcomeFromPaper(paper));
	}
}

async function importTokens(
	tokens: string[],
	parentDir?: string,
): Promise<LookupBatchAddResult | null> {
	if (tokens.length === 0) return null;
	let captured: LookupBatchAddResult | null = null;
	const queued = await enqueueLookupBatch(tokens, {
		onComplete: (result) => {
			captured = result;
		},
		parentDir,
	});
	if (!queued) return null;
	await queued.settled;
	return captured;
}

async function importOneToken(
	token: string,
	parentDir?: string,
): Promise<AlphaXivItemOutcome> {
	let captured: LookupBatchAddResult | null = null;
	const queued = await enqueueLookup([token], {
		onComplete: (result) => {
			captured = result;
		},
		parentDir,
	});
	await queued.settled;
	if (!captured) return { kind: "failed", message: "" };
	return classifyAlphaXivToken(captured);
}

/**
 * Import the planned papers through the identifier batch pipeline.
 * An arXiv id that fails is retried once with the AlphaXiv PDF URL.
 * Both steps use `parentDir` when it is set, so a later library navigation
 * cannot split the fallback into another folder. Omit it to keep the
 * current lookup folder. Papers already in the library are skipped in place.
 * Folder tags are added onto the current tag list.
 */
export async function importAlphaXivPlan(
	items: readonly AlphaXivImportPlanItem[],
	opts: { tagFolders: boolean; importNotes?: boolean; parentDir?: string },
): Promise<AlphaXivImportSummary> {
	const summary: AlphaXivImportSummary = {
		imported: 0,
		skippedExisting: 0,
		failed: 0,
		failures: [],
		revealDir: null,
	};
	if (items.length === 0) return summary;
	const vaultPath = getVaultPath();
	if (!vaultPath) throw new Error(i18n.t("sidebar:alphaxivImport.noVault"));
	const parentDir = opts.parentDir?.trim() || undefined;

	const pathsByArxiv = new Map<string, string>();
	if (opts.importNotes) {
		for (const paper of libraryStore.getState().papers) {
			const key = arxivMatchKey(paper.arxiv_id);
			if (key && paper.path && !pathsByArxiv.has(key))
				pathsByArxiv.set(key, paper.path);
		}
	}
	const toDownload = items.filter(
		(item) => !pathsByArxiv.has(arxivMatchKey(item.arxivId)),
	);
	const batch = await importTokens(
		toDownload.map((item) => item.arxivId),
		parentDir,
	);
	if (toDownload.length && !batch)
		throw new Error(i18n.t("sidebar:alphaxivImport.importFailed"));
	const classified = classifyAlphaXivBatch(
		toDownload,
		batch ?? { imported: [], skipped: [], errors: [] },
	);
	await upgradeUnmatched(
		vaultPath,
		classified.outcomes,
		classified.unmatchedPapers,
	);
	const notes = opts.importNotes
		? {
				added: 0,
				existing: 0,
				excerpts: 0,
				failures: [] as { title: string; message: string }[],
			}
		: undefined;
	if (notes) summary.notes = notes;

	for (const item of items) {
		if (!matchesVault(getVaultPath(), vaultPath)) break;
		const key = arxivMatchKey(item.arxivId);
		const existingPath = pathsByArxiv.get(key);
		let outcome: AlphaXivItemOutcome = existingPath
			? { kind: "existing" }
			: (classified.outcomes.get(key) ?? {
					kind: "failed" as const,
					message: "",
				});
		if (outcome.kind === "failed" && item.pdfUrl) {
			const retried = await importOneToken(item.pdfUrl, parentDir);
			if (retried.kind !== "failed") outcome = retried;
			else if (retried.message) outcome = retried;
		}
		const title = item.title || item.arxivId;
		if (outcome.kind === "failed") {
			summary.failed += 1;
			summary.failures.push({ title, message: outcome.message });
			notes?.failures.push({
				title,
				message:
					outcome.message || i18n.t("sidebar:alphaxivImport.importFailed"),
			});
			continue;
		}
		if (outcome.kind === "created") summary.imported += 1;
		else summary.skippedExisting += 1;
		if (outcome.kind === "created" && !summary.revealDir && outcome.paper) {
			const dir = absolutePaperDir(vaultPath, outcome.paper);
			if (dir) summary.revealDir = dir;
		}
		if (notes) {
			try {
				const path =
					outcome.paper?.path ??
					existingPath ??
					libraryStore
						.getState()
						.papers.find((paper) => arxivMatchKey(paper.arxiv_id) === key)
						?.path;
				if (!path)
					throw new Error(i18n.t("sidebar:alphaxivImport.notesPaperMissing"));
				const result = await importAlphaXivNotes({
					vaultPath,
					path,
					paperGroupId: item.paperGroupId ?? "",
					arxivId: item.arxivId,
				});
				notes.added += result.added;
				notes.existing += result.existing;
				notes.excerpts += result.excerpts;
			} catch (error) {
				notes.failures.push({ title, message: errorText(error) });
			}
		}
		if (existingPath) continue;
		if (!opts.tagFolders) continue;
		try {
			await applyFolderTags(
				vaultPath,
				outcome.paper,
				item.arxivId,
				item.folderNames,
			);
		} catch {
			// paperTagsChange already reports a tag write failure.
		}
	}
	return summary;
}
