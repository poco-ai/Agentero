/**
 * Reading progress for the open vault, shared by the PDF viewer (which
 * records pages) and the library / file tree (which show them). The catalog
 * is authoritative; this store is the in-memory mirror that keeps the two
 * surfaces in step without a refetch per page turn.
 */
import { createStore } from "zustand/vanilla";
import {
	listReadingProgress,
	saveReadingProgress,
	setPaperReadingFinished,
} from "@/lib/paper/api";
import type { PaperReadingProgress } from "@/lib/paper/reading-progress";

type ReadingProgressStore = {
	vaultPath: string | null;
	byPath: ReadonlyMap<string, PaperReadingProgress>;
	loading: boolean;
	/** The map holds this vault's catalog answer (not just optimistic patches). */
	loaded: boolean;
};

export const readingProgressStore = createStore<ReadingProgressStore>(() => ({
	vaultPath: null,
	byPath: new Map(),
	loading: false,
	loaded: false,
}));

function replaceAll(
	vaultPath: string,
	byPath: ReadonlyMap<string, PaperReadingProgress>,
) {
	readingProgressStore.setState({
		vaultPath,
		byPath,
		loading: false,
		loaded: true,
	});
}

function patch(path: string, progress: PaperReadingProgress) {
	const { vaultPath, byPath } = readingProgressStore.getState();
	const next = new Map(byPath);
	next.set(path, progress);
	readingProgressStore.setState({ vaultPath, byPath: next });
}

/**
 * Load every paper's progress for a vault. Surfaces that only display it
 * (the file tree) call this once; the Library passes `force` when it comes
 * back into focus so a paper read elsewhere shows up.
 */
export async function loadReadingProgress(
	vaultPath: string,
	options?: { force?: boolean },
): Promise<void> {
	const state = readingProgressStore.getState();
	if (
		state.vaultPath === vaultPath &&
		(state.loading || (state.loaded && !options?.force))
	) {
		return;
	}
	readingProgressStore.setState({ vaultPath, loading: true });
	const byPath = await listReadingProgress(vaultPath);
	// A vault switch while loading wins: drop the stale answer.
	if (readingProgressStore.getState().vaultPath !== vaultPath) return;
	replaceAll(vaultPath, byPath);
}

/** Record the page the reader is on; the store follows the catalog's answer. */
export async function recordReadingProgress(
	vaultPath: string,
	path: string,
	currentPage: number,
	pageCount: number,
): Promise<void> {
	const saved = await saveReadingProgress(
		vaultPath,
		path,
		currentPage,
		pageCount,
	);
	if (saved) patch(path, saved);
}

/** Mark a paper finished / unfinished and mirror the result. */
export async function setReadingFinished(
	vaultPath: string,
	path: string,
	finished: boolean,
): Promise<void> {
	const saved = await setPaperReadingFinished(vaultPath, path, finished);
	if (saved) patch(path, saved);
}
