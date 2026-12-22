/**
 * How far a paper's PDF has been read, and whether the reader marked it
 * finished. The catalog owns the numbers (`paper_reading_progress`); this
 * module is the shared vocabulary the library, the tree and the viewer use.
 */
import type { ReadingProgress } from "@/generated/bindings";

export type PaperReadingProgress = ReadingProgress;

/** What the library shows: unread, in progress, or finished. */
export type ReadingState = "unread" | "reading" | "read";

/** A paper is "reading" once the reader got past the first page. */
export function readingState(
	progress: PaperReadingProgress | undefined,
): ReadingState {
	if (!progress) return "unread";
	if (progress.finished) return "read";
	return progress.furthestPage > 1 ? "reading" : "unread";
}

/** Share of the paper read, 0–1. A finished paper is 1 even without pages. */
export function readingFraction(
	progress: PaperReadingProgress | undefined,
): number {
	if (!progress) return 0;
	if (progress.finished) return 1;
	if (progress.pageCount <= 0) return 0;
	return Math.min(1, Math.max(0, progress.furthestPage / progress.pageCount));
}

/** Sort key for "how much is left": finished papers sort as fully read. */
export function readingSortValue(
	progress: PaperReadingProgress | undefined,
): number {
	if (!progress) return Number.NEGATIVE_INFINITY;
	if (progress.finished) return Number.POSITIVE_INFINITY;
	if (progress.pageCount <= 0) return Number.NEGATIVE_INFINITY;
	return progress.furthestPage / progress.pageCount;
}
