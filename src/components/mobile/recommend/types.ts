import type { RecommendItem } from "@/lib/recommend";

/**
 * Unified paper recommendation card model shared by the desktop arXiv daily
 * feed (over Bridge) and any future standalone Recommendation Service.
 */
export type MobileRecommendationItem = {
	id: string;
	title: string;
	authors: string[];
	summary: string;
	publishedAt?: string;
	categories: string[];
	score?: number;
	reason?: string;
	pdfUrl?: string;
	externalUrl?: string;
	source: "desktop-arxiv" | "custom-service";
};

/**
 * Reserved configuration contract for plugging in an external Recommendation
 * Service endpoint in future releases.
 */
export type RecommendServiceConfig = {
	endpointUrl: string;
	topics: string[];
};

export function recommendationFromArxivItem(
	item: RecommendItem,
	categories: string[] = [],
): MobileRecommendationItem {
	const arxivId = item.arxivId.trim();
	return {
		id: arxivId || item.title,
		title: item.title,
		authors: [],
		summary: item.abstract ?? "",
		publishedAt: item.publishedAt ?? undefined,
		categories,
		score: typeof item.score === "number" ? item.score : undefined,
		pdfUrl: arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined,
		externalUrl:
			item.url || (arxivId ? `https://arxiv.org/abs/${arxivId}` : undefined),
		source: "desktop-arxiv",
	};
}
