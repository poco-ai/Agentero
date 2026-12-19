/**
 * Reading progress for the open vault, shared by the PDF viewer (which
 * records pages) and the library / file tree (which show them). The catalog
 * is authoritative; this store is the in-memory mirror that keeps the two
 * surfaces in step without a refetch per page turn.
 */
import { createStore } from "zustand/vanilla";
import { matchesVault } from "@/lib/core/path";
import {
	listReadingProgress,
	saveReadingProgress,
	setPaperReadingFinished,
} from "@/lib/paper/api";
import type { PaperReadingProgress } from "@/lib/paper/reading-progress";
import { currentVaultSession } from "@/lib/vault/store";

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

function projection(vaultPath: string) {
	const session = currentVaultSession();
	if (!matchesVault(session.vaultPath, vaultPath) || !session.isActive())
		return;
	if (!matchesVault(readingProgressStore.getState().vaultPath, vaultPath)) {
		session.onDispose(() =>
			readingProgressStore.setState(readingProgressStore.getInitialState()),
		);
		readingProgressStore.setState({
			...readingProgressStore.getInitialState(),
			vaultPath,
		});
	}
	return session;
}

async function updateProgress(
	vaultPath: string,
	path: string,
	write: () => Promise<PaperReadingProgress | null>,
) {
	const session = projection(vaultPath);
	if (!session) return;
	const saved = await write();
	if (!saved || !session.isActive()) return;
	const { byPath } = readingProgressStore.getState();
	const previous = byPath.get(path);
	if (previous && previous.updatedAt > saved.updatedAt) return;
	readingProgressStore.setState({ byPath: new Map(byPath).set(path, saved) });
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
	const session = projection(vaultPath);
	if (!session) return;
	const { byPath: before, loading, loaded } = readingProgressStore.getState();
	if (loading || (loaded && !options?.force)) return;
	readingProgressStore.setState({ loading: true });
	try {
		const result = await listReadingProgress(vaultPath);
		if (!session.isActive()) return;
		// Preserve saves completed while this particular list was in flight.
		const current = readingProgressStore.getState().byPath;
		if (current !== before) {
			for (const [path, saved] of current) {
				if (
					saved !== before.get(path) &&
					saved.updatedAt >= (result.get(path)?.updatedAt ?? "")
				)
					result.set(path, saved);
			}
		}
		readingProgressStore.setState({ byPath: result, loaded: true });
	} finally {
		if (session.isActive()) readingProgressStore.setState({ loading: false });
	}
}

/** Record the page the reader is on; the store follows the catalog's answer. */
export async function recordReadingProgress(
	vaultPath: string,
	path: string,
	currentPage: number,
	pageCount: number,
): Promise<void> {
	return updateProgress(vaultPath, path, () =>
		saveReadingProgress(vaultPath, path, currentPage, pageCount),
	);
}

/** Mark a paper finished / unfinished and mirror the result. */
export async function setReadingFinished(
	vaultPath: string,
	path: string,
	finished: boolean,
): Promise<void> {
	return updateProgress(vaultPath, path, () =>
		setPaperReadingFinished(vaultPath, path, finished),
	);
}
