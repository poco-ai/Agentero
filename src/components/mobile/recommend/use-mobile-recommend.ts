import { useCallback, useEffect, useState } from "react";
import {
	type MobileRecommendationItem,
	type RecommendServiceConfig,
	recommendationFromArxivItem,
} from "@/components/mobile/recommend/types";
import { bridgeRpc } from "@/lib/bridge/client";
import { readJsonStorage, writeJsonStorage } from "@/lib/core/storage";
import type { RecommendResult } from "@/lib/recommend";

const CONFIG_STORAGE_KEY = "agentero-mobile-recommend-service";

const DEFAULT_CONFIG: RecommendServiceConfig = {
	endpointUrl: "",
	topics: [],
};

export function useMobileRecommend({
	paired,
	connected,
	visible,
}: {
	paired: boolean;
	connected: boolean;
	visible: boolean;
}) {
	const [config, setConfigState] = useState<RecommendServiceConfig>(() =>
		readJsonStorage<RecommendServiceConfig>(CONFIG_STORAGE_KEY, DEFAULT_CONFIG),
	);
	const [items, setItems] = useState<MobileRecommendationItem[]>([]);
	const [generatedAt, setGeneratedAt] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const updateConfig = useCallback((next: RecommendServiceConfig) => {
		setConfigState(next);
		writeJsonStorage(CONFIG_STORAGE_KEY, next);
	}, []);

	const loadFeed = useCallback(
		async (forceRefresh = false) => {
			setLoading(true);
			setError(null);
			try {
				// 1. If the user configured a future custom recommendation service URL, fetch from it.
				const endpoint = config.endpointUrl.trim();
				if (endpoint) {
					const response = await fetch(endpoint, {
						headers: { Accept: "application/json" },
					});
					if (!response.ok) {
						throw new Error(`HTTP ${response.status}`);
					}
					const payload = (await response.json()) as {
						items?: MobileRecommendationItem[];
						generatedAt?: string;
					};
					setItems(
						(payload.items ?? []).map((item) => ({
							...item,
							source: "custom-service",
						})),
					);
					setGeneratedAt(payload.generatedAt ?? null);
					return;
				}

				// 2. Otherwise, when paired with desktop, reuse desktop's stored arXiv daily recommendation.
				if (!paired || !connected) {
					setItems([]);
					setGeneratedAt(null);
					return;
				}
				const result = forceRefresh
					? await bridgeRpc<RecommendResult>("recommend_arxiv", { force: true })
					: await bridgeRpc<RecommendResult | null>("recommend_arxiv_last");
				if (result && result.items.length > 0) {
					setItems(
						result.items.map((item) =>
							recommendationFromArxivItem(item, result.categories ?? []),
						),
					);
					setGeneratedAt(result.computedAt ?? null);
				} else {
					setItems([]);
					setGeneratedAt(null);
				}
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setLoading(false);
			}
		},
		[config.endpointUrl, connected, paired],
	);

	useEffect(() => {
		if (!visible) return;
		void loadFeed(false);
	}, [loadFeed, visible]);

	return {
		items,
		generatedAt,
		loading,
		error,
		config,
		updateConfig,
		refresh: () => void loadFeed(true),
	};
}
