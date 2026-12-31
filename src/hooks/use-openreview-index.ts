import { useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import {
	openReviewIndex,
	paperReviewListing,
} from "@/lib/paper/openreview-index";
import { readReviewSummaries } from "@/lib/paper/openreview-lookup";
import type { PaperMetadata } from "@/lib/paper/types";

export function useOpenReviewIndex(
	vaultPath: string | null,
	papers: readonly PaperMetadata[],
) {
	const index = useStore(openReviewIndex);
	const loaded = useRef(false);
	useEffect(() => {
		let current: AbortController | undefined;
		function read(refresh: boolean) {
			current?.abort();
			const controller = new AbortController();
			current = controller;
			void readReviewSummaries(
				vaultPath,
				papers,
				controller.signal,
				refresh,
			).then(() => {
				if (!controller.signal.aborted) loaded.current = true;
			});
		}
		// A different window can refresh or revoke a local cache without
		// changing any bibliographic metadata.
		const onFocus = () => read(true);
		read(!loaded.current);
		window.addEventListener("focus", onFocus);
		return () => {
			window.removeEventListener("focus", onFocus);
			current?.abort();
		};
	}, [vaultPath, papers]);
	return useMemo(
		() =>
			new Map(
				papers.map((p) => [p.path, paperReviewListing(index, vaultPath, p)]),
			),
		[index, papers, vaultPath],
	);
}
