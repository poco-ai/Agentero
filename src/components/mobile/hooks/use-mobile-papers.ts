import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeRpc } from "@/lib/bridge/client";
import type { PaperMetadata } from "@/lib/paper/types";
import {
	type LibrarySnapshot,
	loadShelf,
	type PinnedPaper,
	saveSnapshot,
} from "../offline-library";
import type { ReaderPdf } from "../reader-source";
import { useMobileDownloads } from "./use-mobile-downloads";

const PAPERS_POLL_INTERVAL_MS = 120_000;
const EMPTY: PaperMetadata[] = [];
type Shelf = "all" | "recent" | "saved" | "later";
type ReaderSource = Partial<ReaderPdf>;

export function useMobilePapers({
	paired,
	connected,
	libraryVisible,
	scope,
}: {
	paired: boolean;
	connected: boolean;
	libraryVisible: boolean;
	scope: string;
}) {
	const [snapshot, setSnapshot] = useState<
		(LibrarySnapshot & { scope: string }) | null
	>(null);
	const [pins, setPins] = useState<PinnedPaper[]>([]);
	const [shelf, setShelf] = useState<Shelf>("all");
	const [details, setDetails] = useState<{
		paper: PaperMetadata;
		source?: ReaderSource;
	} | null>(null);
	const [loading, setLoading] = useState(true);
	const [failed, setFailed] = useState(false);
	const [storageFailed, setStorageFailed] = useState(false);
	const [restoring, setRestoring] = useState(true);
	const pending = useRef<Promise<void> | null>(null);
	const generation = useRef(0);
	const shelfRevision = useRef(0);

	useEffect(() => {
		let active = true;
		setPins([]);
		setSnapshot(null);
		setFailed(false);
		setStorageFailed(false);
		setRestoring(paired && !!scope);
		if (!paired || !scope) return;
		const revision = shelfRevision.current;
		void loadShelf(scope)
			.then(({ snapshot: cached, pins: stored }) => {
				if (!active) return;
				if (revision === shelfRevision.current) setPins(stored);
				if (cached) setSnapshot((current) => current ?? { ...cached, scope });
			})
			.catch(() => {
				if (active) setStorageFailed(true);
			})
			.finally(() => {
				if (active) setRestoring(false);
			});
		return () => {
			active = false;
		};
	}, [scope, paired]);

	const refresh = useCallback(() => {
		if (!paired || !connected) return Promise.resolve();
		if (pending.current) return pending.current;
		const token = generation.current;
		setLoading(true);
		const request = bridgeRpc<PaperMetadata[]>("paper_list")
			.then((papers) => {
				if (token !== generation.current) return;
				if (!Array.isArray(papers)) throw new Error("Invalid catalog");
				const next = { scope, papers, updated: Date.now() };
				setSnapshot(next);
				setFailed(false);
				if (scope)
					void saveSnapshot(scope, next).catch(() => {
						if (token === generation.current) setStorageFailed(true);
					});
			})
			.catch(() => {
				if (token === generation.current) setFailed(true);
			})
			.finally(() => {
				if (token === generation.current) {
					pending.current = null;
					setLoading(false);
				}
			});
		pending.current = request;
		return request;
	}, [paired, connected, scope]);

	useEffect(() => {
		setLoading(false);
		const invalidate = () => {
			generation.current++;
			pending.current = null;
		};
		if (!paired || !connected || !libraryVisible) return invalidate;
		void refresh();
		const visible = () => {
			if (document.visibilityState === "visible") void refresh();
		};
		const timer = window.setInterval(visible, PAPERS_POLL_INTERVAL_MS);
		document.addEventListener("visibilitychange", visible);
		window.addEventListener("focus", visible);
		return () => {
			invalidate();
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", visible);
			window.removeEventListener("focus", visible);
		};
	}, [paired, connected, libraryVisible, refresh]);

	const onPin = (id: string, pin?: PinnedPaper) => {
		shelfRevision.current++;
		setPins((previous) => [
			...(pin ? [pin] : []),
			...previous.filter((p) => p.paper.id !== id),
		]);
	};
	const current = paired && scope === snapshot?.scope ? snapshot : null;
	const onChange = (paper: PaperMetadata) => {
		if (!current) return;
		generation.current++;
		pending.current = null;
		setLoading(false);
		const next = {
			...current,
			papers: current.papers.map((row) => (row.id === paper.id ? paper : row)),
		};
		setSnapshot(next);
		void saveSnapshot(scope, next).catch(() => setStorageFailed(true));
	};
	const papers = current?.papers ?? EMPTY;
	const downloads = useMobileDownloads(scope, onPin);
	return {
		papers,
		loading: loading || restoring,
		libraryState: {
			papers,
			loading: loading || restoring,
			shelf,
			setShelf,
			details,
			showDetails: (paper: PaperMetadata, source?: ReaderSource) =>
				setDetails({ paper, source }),
			closeDetails: () => setDetails(null),
			downloads,
			failed,
			storageFailed,
			updated: current?.updated,
			refresh,
			pins,
			onPin,
			onChange,
			restoring,
		},
	};
}
export type LibraryState = ReturnType<typeof useMobilePapers>["libraryState"];
