import { useEffect, useMemo } from "react";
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
	useEffect(() => {
		const controller = new AbortController();
		void readReviewSummaries(vaultPath, papers, controller.signal);
		return () => controller.abort();
	}, [vaultPath, papers]);
	return useMemo(
		() =>
			new Map(
				papers.map((p) => [p.path, paperReviewListing(index, vaultPath, p)]),
			),
		[index, papers, vaultPath],
	);
}
