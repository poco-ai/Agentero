/**
 * Pure-TS coordination bus for PDF card, ask, selection-translate, and note
 * editor interactions.
 *
 * Breaks circular React hook dependencies in `PdfViewerInner` without
 * scattering 6 mutable `useRef` back-patches across render: each cluster
 * registers its handlers once (returning an unsubscribe cleanup), and card
 * lifecycle callbacks dispatch through the bus with stable identities.
 */

import type { ActiveSelectionCard } from "@/lib/pdf/selection/types";

type PdfTranslateInteractionHandlers = {
	stopSession: () => void;
	discardUnpinnedOnClose: (id: string) => void;
	clearError: () => void;
};

type PdfAskInteractionHandlers = {
	clearError: () => void;
	closeChrome: (threadId: string) => void;
};

type PdfEditorInteractionHandlers = {
	close: () => void;
};

type PdfInteractionBus = {
	registerTranslateHandlers: (
		handlers: PdfTranslateInteractionHandlers,
	) => () => void;
	registerAskHandlers: (handlers: PdfAskInteractionHandlers) => () => void;
	registerEditorHandlers: (
		handlers: PdfEditorInteractionHandlers,
	) => () => void;
	stopTranslateSession: () => void;
	onCardOpen: (card: ActiveSelectionCard) => void;
	onCardClose: (card: ActiveSelectionCard | null) => void;
};

export function createPdfInteractionBus(): PdfInteractionBus {
	let translate: PdfTranslateInteractionHandlers | null = null;
	let ask: PdfAskInteractionHandlers | null = null;
	let editor: PdfEditorInteractionHandlers | null = null;

	return {
		registerTranslateHandlers(handlers) {
			translate = handlers;
			return () => {
				if (translate === handlers) translate = null;
			};
		},
		registerAskHandlers(handlers) {
			ask = handlers;
			return () => {
				if (ask === handlers) ask = null;
			};
		},
		registerEditorHandlers(handlers) {
			editor = handlers;
			return () => {
				if (editor === handlers) editor = null;
			};
		},
		stopTranslateSession() {
			translate?.stopSession();
		},
		onCardOpen(card) {
			if (card.kind === "ask") {
				ask?.clearError();
				editor?.close();
			}
			if (card.kind === "translate") {
				translate?.clearError();
			}
		},
		onCardClose(card) {
			if (card?.kind === "ask") {
				ask?.closeChrome(card.id);
			}
			if (card?.kind === "translate") {
				translate?.clearError();
				translate?.discardUnpinnedOnClose(card.id);
			}
			editor?.close();
		},
	};
}
