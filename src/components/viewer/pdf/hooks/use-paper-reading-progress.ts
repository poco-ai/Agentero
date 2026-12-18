/**
 * Records how far the reader has got in a paper's PDF.
 *
 * Deliberately separate from the resume position (`reading-position.ts`):
 * that one answers "where do I open this next time" and lives in
 * localStorage, this one answers "how much of this paper have I read" and
 * lives in the catalog so the library can show it.
 */
import { useEffect, useRef } from "react";
import { recordReadingProgress } from "@/lib/paper/reading-progress-store";

/** Long enough that skimming a page does not write, short enough to keep. */
const SAVE_DEBOUNCE_MS = 1200;

type UsePaperReadingProgressOptions = {
	vaultPath: string | null;
	/** Vault-relative paper folder; `null` for a loose PDF. */
	paperRelPath: string | null;
	/** 1-based page the reader is on. */
	currentPage: number;
	totalPages: number;
	/** Translation panes and plain previews do not count as reading. */
	enabled?: boolean;
};

export function usePaperReadingProgress({
	vaultPath,
	paperRelPath,
	currentPage,
	totalPages,
	enabled = true,
}: UsePaperReadingProgressOptions): void {
	const sent = useRef<{ path: string; page: number; total: number } | null>(
		null,
	);
	const latest = useRef({ vaultPath, paperRelPath, currentPage, totalPages });
	latest.current = { vaultPath, paperRelPath, currentPage, totalPages };

	useEffect(() => {
		if (!enabled || !vaultPath || !paperRelPath) return;
		if (totalPages < 1 || currentPage < 1) return;
		const last = sent.current;
		if (
			last &&
			last.path === paperRelPath &&
			last.page === currentPage &&
			last.total === totalPages
		) {
			return;
		}
		const id = setTimeout(() => {
			sent.current = {
				path: paperRelPath,
				page: currentPage,
				total: totalPages,
			};
			void recordReadingProgress(
				vaultPath,
				paperRelPath,
				currentPage,
				totalPages,
			);
		}, SAVE_DEBOUNCE_MS);
		return () => clearTimeout(id);
	}, [enabled, vaultPath, paperRelPath, currentPage, totalPages]);

	// Closing the paper right after a page turn must not lose that page.
	useEffect(
		() => () => {
			const {
				vaultPath: vault,
				paperRelPath: path,
				currentPage: page,
				totalPages: total,
			} = latest.current;
			if (!enabled || !vault || !path || total < 1 || page < 1) return;
			const last = sent.current;
			if (last && last.path === path && last.page === page) return;
			sent.current = { path, page, total };
			void recordReadingProgress(vault, path, page, total);
		},
		[enabled],
	);
}
