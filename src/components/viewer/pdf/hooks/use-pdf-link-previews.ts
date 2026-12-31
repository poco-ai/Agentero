import type { PdfLinkAnnoObject } from "@embedpdf/models";
import { useCallback, useEffect, useMemo } from "react";
import { EPHEMERAL_PREVIEW_OPEN_MS } from "@/components/viewer/pdf/floating-hover";
import { useHoverIntent } from "@/components/viewer/pdf/hooks/use-hover-intent";
import {
	type UsePdfCitationsOptions,
	usePdfCitations,
} from "@/components/viewer/pdf/hooks/use-pdf-citations";
import {
	type UsePdfCrossrefPreviewOptions,
	usePdfCrossrefPreview,
} from "@/components/viewer/pdf/hooks/use-pdf-crossref-preview";
import { usePdfLinkUrlTip } from "@/components/viewer/pdf/hooks/use-pdf-link-url-tip";
import type { ScreenPoint } from "@/components/viewer/pdf/types";
import {
	linkPreviewDragActive,
	subscribeLinkPreviewDrag,
} from "@/lib/pdf/link-preview-drag";

type PreviewOptions = Omit<UsePdfCitationsOptions, "onPreviewShow"> &
	Pick<
		UsePdfCrossrefPreviewOptions,
		"engineRef" | "docCapRef" | "supplementImageUrl"
	> & {
		/** The companion selection menu cancels pending opens without dismissing a visible card. */
		suppression: "dismiss" | "cancel" | null;
	};

export function usePdfLinkPreviews(options: PreviewOptions) {
	const { docId, suppression, isRemotePaper = false } = options;
	const {
		linkUrlTip,
		clearLinkUrlTip,
		handleLinkUrlHover: hoverUrl,
		markLinkUrlHoverEnter,
		scheduleLinkUrlHide,
	} = usePdfLinkUrlTip();

	// Both hooks retain the latest callbacks and invoke them only on interaction.
	function dismissOtherPreviews() {
		clearCrossrefPreview();
		clearLinkUrlTip();
	}
	const {
		citationLinks,
		pageOrigins,
		getPageCitationDestPoints,
		citationPreview,
		citationImport,
		markCitationHoverEnter,
		scheduleCitationHide,
		clearCitationPreview,
		handleCitationLinkHover,
		handleCitationLinkActivate,
		hasCitationMatch,
	} = usePdfCitations({
		...options,
		onPreviewShow: dismissOtherPreviews,
		onInternalJump(target) {
			// A jump can strand the pointer without firing pointerleave (#528).
			dismissOtherPreviews();
			options.onInternalJump?.(target);
		},
	});
	const {
		crossrefPreview,
		clearCrossrefPreview,
		handleCrossrefLinkHover,
		markCrossrefHoverEnter,
		scheduleCrossrefHide,
	} = usePdfCrossrefPreview({
		...options,
		hasCitationMatch,
		onSupplementPreview: hoverUrl,
		onPreviewShow() {
			clearCitationPreview();
			clearLinkUrlTip();
		},
	});

	// Only delay opening (#1213). Leaving hands off to the cards' sticky-hide timers.
	const links = useHoverIntent<{
		link: PdfLinkAnnoObject;
		clientPoint?: ScreenPoint | null;
	}>({
		delayMs: EPHEMERAL_PREVIEW_OPEN_MS,
		onOpen({ link, clientPoint }) {
			handleCitationLinkHover(link, clientPoint);
			handleCrossrefLinkHover(link, clientPoint);
		},
		onLeave() {
			handleCitationLinkHover(null);
			handleCrossrefLinkHover(null);
		},
	});
	const urls = useHoverIntent<{ url: string; clientPoint: ScreenPoint }>({
		delayMs: EPHEMERAL_PREVIEW_OPEN_MS,
		onOpen: ({ url, clientPoint }) => hoverUrl(url, clientPoint),
		onLeave: () => hoverUrl(null),
	});

	const cancel = useCallback(() => {
		links.cancel();
		urls.cancel();
	}, [links, urls]);
	const dismiss = useCallback(() => {
		cancel();
		clearCitationPreview();
		clearCrossrefPreview();
		clearLinkUrlTip();
	}, [cancel, clearCitationPreview, clearCrossrefPreview, clearLinkUrlTip]);
	useEffect(() => subscribeLinkPreviewDrag(dismiss), [dismiss]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: pending opens belong to one document.
	useEffect(cancel, [docId, cancel]);
	useEffect(() => {
		if (suppression === "dismiss") dismiss();
		else if (suppression === "cancel") cancel();
	}, [suppression, cancel, dismiss]);

	// DOM translation drags can begin before the viewer renders its selection.
	const handleLinkHover = useCallback(
		(link: PdfLinkAnnoObject | null, clientPoint?: ScreenPoint | null) => {
			if (suppression || linkPreviewDragActive()) return dismiss();
			if (!link) return links.leave();
			links.enter({ link, clientPoint });
		},
		[suppression, dismiss, links],
	);
	const handleLinkUrlHover = useCallback(
		(url: string | null, clientPoint?: ScreenPoint | null) => {
			if (suppression || linkPreviewDragActive()) {
				urls.cancel();
				clearLinkUrlTip();
				return;
			}
			const trimmed = url?.trim();
			if (!trimmed || !clientPoint) return urls.leave();
			urls.enter({ url: trimmed, clientPoint });
		},
		[suppression, urls, clearLinkUrlTip],
	);

	const citationImportMenu = useMemo(
		() =>
			citationImport
				? {
						folders: citationImport.folders,
						lastImportParentDir: citationImport.lastImportParentDir,
						importingId: citationImport.importingId,
						onImport: citationImport.importCitation,
						onOpenChange(open: boolean) {
							if (open) markCitationHoverEnter();
							else scheduleCitationHide();
						},
						remotePaper: isRemotePaper,
					}
				: undefined,
		[
			citationImport,
			markCitationHoverEnter,
			scheduleCitationHide,
			isRemotePaper,
		],
	);

	return {
		citationLinks,
		pageOrigins,
		getPageCitationDestPoints,
		handleCitationLinkActivate,
		handleLinkHover,
		handleLinkUrlHover,
		citationPreview,
		markCitationHoverEnter,
		scheduleCitationHide,
		citationImportMenu,
		crossrefPreview,
		markCrossrefHoverEnter,
		scheduleCrossrefHide,
		linkUrlTip,
		markLinkUrlHoverEnter,
		scheduleLinkUrlHide,
	};
}
