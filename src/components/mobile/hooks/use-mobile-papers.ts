import { useCallback, useEffect, useState } from "react";
import { bridgeRpc } from "@/lib/bridge/client";
import type { PaperMetadata } from "@/lib/paper/types";

const PAPERS_POLL_INTERVAL_MS = 15_000;

/**
 * Keeps the paper list fresh over the bridge: fetch on connect, refresh when
 * the app becomes visible, poll while the library tab is shown, and allow
 * optimistic read-status toggles synced back to the desktop catalog.
 */
export function useMobilePapers({
	paired,
	connected,
	libraryVisible,
}: {
	paired: boolean;
	connected: boolean;
	libraryVisible: boolean;
}) {
	const [papers, setPapers] = useState<PaperMetadata[]>([]);
	const [loading, setLoading] = useState(false);

	const refresh = useCallback(async () => {
		if (!paired || !connected) return;
		setLoading(true);
		try {
			const next = await bridgeRpc<PaperMetadata[]>("paper_list");
			setPapers(next);
		} catch {
			// Keep the last successful list during a transient bridge failure.
		} finally {
			setLoading(false);
		}
	}, [connected, paired]);

	const togglePaperRead = useCallback(async (paper: PaperMetadata) => {
		if (!paper.path) return;
		const nextRead = !paper.is_read;
		setPapers((current) =>
			current.map((item) =>
				item.id === paper.id ? { ...item, is_read: nextRead } : item,
			),
		);
		try {
			await bridgeRpc("paper_set_is_read", {
				path: paper.path,
				isRead: nextRead,
			});
		} catch {
			// Revert on failure
			setPapers((current) =>
				current.map((item) =>
					item.id === paper.id ? { ...item, is_read: paper.is_read } : item,
				),
			);
		}
	}, []);

	useEffect(() => {
		if (!paired) {
			setPapers([]);
			setLoading(false);
			return;
		}
		if (!connected) return;

		void refresh();
		const refreshWhenVisible = () => {
			if (document.visibilityState === "visible") void refresh();
		};
		window.addEventListener("focus", refreshWhenVisible);
		document.addEventListener("visibilitychange", refreshWhenVisible);
		const interval = window.setInterval(() => {
			if (document.visibilityState === "visible" && libraryVisible) {
				void refresh();
			}
		}, PAPERS_POLL_INTERVAL_MS);

		return () => {
			window.removeEventListener("focus", refreshWhenVisible);
			document.removeEventListener("visibilitychange", refreshWhenVisible);
			window.clearInterval(interval);
		};
	}, [libraryVisible, connected, paired, refresh]);

	return { papers, loading, refresh, togglePaperRead };
}
