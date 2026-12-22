/**
 * Combine the catalog's paper read mark with the PDF page statistics for
 * display. A stale progress snapshot must never override the catalog mark.
 */
import type { ReadingProgress } from "@/generated/bindings";

export type PaperReadingProgress = Omit<ReadingProgress, "finished">;

/** What the library shows: unread, in progress, or finished. */
export type ReadingState = "unread" | "reading" | "read";

/** A paper is "reading" once the reader got past the first page. */
export function readingState(
	progress: PaperReadingProgress | undefined,
	isRead: boolean,
): ReadingState {
	if (isRead) return "read";
	return (progress?.furthestPage ?? 0) > 1 ? "reading" : "unread";
}

/** Share of the paper read, 0–1. A finished paper is 1 even without pages. */
export function readingFraction(
	progress: PaperReadingProgress | undefined,
	isRead: boolean,
): number {
	if (isRead) return 1;
	if (!progress || progress.pageCount <= 0) return 0;
	return Math.min(1, Math.max(0, progress.furthestPage / progress.pageCount));
}

/** Sort key for "how much is left": finished papers sort as fully read. */
export function readingSortValue(
	progress: PaperReadingProgress | undefined,
	isRead: boolean,
): number {
	if (isRead) return Number.POSITIVE_INFINITY;
	if (!progress || progress.pageCount <= 0) return Number.NEGATIVE_INFINITY;
	return progress.furthestPage / progress.pageCount;
}
