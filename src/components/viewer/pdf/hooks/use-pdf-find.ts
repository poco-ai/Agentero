/**
 * ⌘F find bar for the EmbedPDF viewer: open/close chrome, the debounced
 * full-document query, and prev/next navigation that scrolls the match into
 * view.
 *
 * Split out because nothing else in the viewer reads the find state — the
 * search plugin is the only consumer — while the ⌘F listener and the debounce
 * timer are easy to break when they sit next to unrelated effects. The
 * `useSearch` capability itself stays in each viewer inner (plugin context)
 * and is injected here.
 */

import type { ScrollScope } from "@embedpdf/plugin-scroll/react";
import type {
	SearchDocumentState,
	SearchScope,
} from "@embedpdf/plugin-search/react";
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useDebouncedCallback } from "@/hooks/use-debounce";
import { subscribePdfFind } from "@/lib/pdf/find-request";
import { pdfSurfaceOwnsFind } from "@/lib/pdf/keyboard-ownership";
import { scrollToPdfPoint } from "@/lib/pdf/region-navigation";
import { domSelectionSeed, normalizeFindSeed } from "@/lib/shell/find-seed";
import { isFindShortcut } from "@/lib/shell/shortcuts";

/** How long the query rests before a full-document search is issued. */
const FIND_DEBOUNCE_MS = 250;

export type UsePdfFindOptions = {
	/** ⌘F only opens the bar while the PDF host is hovered or focused. */
	hostRef: RefObject<HTMLDivElement | null>;
	search: SearchScope | null;
	searchState: SearchDocumentState;
	scroll: ScrollScope | null;
	/**
	 * Text to pre-fill the bar with, normally the settled PDF selection. Read
	 * lazily on each ⌘F so re-selecting updates the query.
	 */
	getSeed?: () => string | null;
	/** Paper this viewer shows; scopes the find requests side panels publish. */
	paperPath?: string | null;
	/** The PDF file itself, when the request targets one file rather than a paper. */
	filePath?: string | null;
};

export type PdfFind = {
	findOpen: boolean;
	findQuery: string;
	setFindQuery: Dispatch<SetStateAction<string>>;
	findInputRef: RefObject<HTMLInputElement | null>;
	/** Total matches for the current query. */
	findTotal: number;
	/** 0-based index of the focused match. */
	findActiveIndex: number;
	findNext: () => void;
	findPrev: () => void;
	closeFind: () => void;
};

export function usePdfFind({
	hostRef,
	search,
	searchState,
	scroll,
	getSeed,
	paperPath = null,
	filePath = null,
}: UsePdfFindOptions): PdfFind {
	const [findOpen, setFindOpen] = useState(false);
	const [findQuery, setFindQuery] = useState("");
	const findInputRef = useRef<HTMLInputElement>(null);
	// Latest-ref: the listener below must not re-subscribe on every render.
	const getSeedRef = useRef(getSeed);
	getSeedRef.current = getSeed;

	// Run a debounced full-document search as the query changes.
	const scheduleSearch = useDebouncedCallback((q: string) => {
		void search?.searchAllPages(q);
	}, FIND_DEBOUNCE_MS);
	useEffect(() => {
		if (!search) return;
		const q = findQuery.trim();
		if (!q) {
			scheduleSearch.cancel();
			search.stopSearch();
			return;
		}
		scheduleSearch(q);
		return () => scheduleSearch.cancel();
	}, [findQuery, search, scheduleSearch]);

	// Switching between the source and translated PDF replaces the search
	// scope. Stop the previous scope so its stale result state cannot reappear
	// when the reader switches back.
	useEffect(() => {
		if (!search) return;
		return () => search.stopSearch();
	}, [search]);

	/**
	 * Seed order: the settled page selection (canvas quote or reflowed DOM
	 * text) → any remaining DOM selection inside the host. The input is
	 * re-selected so typing replaces the query.
	 */
	const openFind = useCallback(() => {
		const seed =
			normalizeFindSeed(getSeedRef.current?.()) ??
			domSelectionSeed(hostRef.current);
		if (seed) setFindQuery(seed);
		setFindOpen(true);
		search?.startSearch();
		setTimeout(() => findInputRef.current?.select(), 0);
	}, [hostRef, search]);

	// Cmd/Ctrl+F opens the in-document find bar when the PDF host is focused.
	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const onKey = (e: KeyboardEvent) => {
			if (!isFindShortcut(e) || !pdfSurfaceOwnsFind(host)) return;
			e.preventDefault();
			openFind();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [hostRef, openFind]);

	// Side panels can ask the viewer to locate a sentence they know about.
	useEffect(() => {
		return subscribePdfFind(
			(request) => {
				setFindQuery(request.query);
				setFindOpen(true);
				search?.startSearch();
			},
			{ paperPath, filePath },
		);
	}, [search, paperPath, filePath]);

	const scrollToResult = useCallback(
		(idx: number) => {
			const r = searchState.results[idx];
			if (r) scrollToPdfPoint(scroll, r.pageIndex, r.rects[0]?.origin);
		},
		[searchState.results, scroll],
	);

	// A fresh search activates its first match without a next/prev press; scroll
	// to it too, or a match below the fold stays invisible on a zoomed-in page.
	const prevActiveIndexRef = useRef(-1);
	useEffect(() => {
		const idx = searchState.activeResultIndex;
		const prev = prevActiveIndexRef.current;
		prevActiveIndexRef.current = idx;
		if (prev < 0 && idx >= 0) scrollToResult(idx);
	}, [searchState.activeResultIndex, scrollToResult]);

	const closeFind = () => {
		setFindOpen(false);
		setFindQuery("");
		search?.stopSearch();
	};

	return {
		findOpen,
		findQuery,
		setFindQuery,
		findInputRef,
		findTotal: searchState.total,
		findActiveIndex: searchState.activeResultIndex,
		findNext: () => scrollToResult(search?.nextResult() ?? -1),
		findPrev: () => scrollToResult(search?.previousResult() ?? -1),
		closeFind,
	};
}
