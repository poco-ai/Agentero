import { describe, expect, it, vi } from "vitest";
import { createPdfInteractionBus } from "@/lib/pdf/interaction-bus";
import type { ActiveSelectionCard } from "@/lib/pdf/selection/types";

const askCard: ActiveSelectionCard = {
	kind: "ask",
	id: "ask-1",
};

const translateCard: ActiveSelectionCard = {
	kind: "translate",
	id: "tr-1",
};

describe("createPdfInteractionBus", () => {
	it("is safe to dispatch before any handler registers", () => {
		const bus = createPdfInteractionBus();
		expect(() => bus.stopTranslateSession()).not.toThrow();
		expect(() => bus.onCardOpen(askCard)).not.toThrow();
		expect(() => bus.onCardClose(translateCard)).not.toThrow();
		expect(() => bus.onCardClose(null)).not.toThrow();
	});

	it("clears ask error and closes editor when opening an ask card", () => {
		const bus = createPdfInteractionBus();
		const askClear = vi.fn();
		const askCloseChrome = vi.fn();
		const translateClear = vi.fn();
		const editorClose = vi.fn();

		bus.registerAskHandlers({
			clearError: askClear,
			closeChrome: askCloseChrome,
		});
		bus.registerTranslateHandlers({
			stopSession: vi.fn(),
			discardUnpinnedOnClose: vi.fn(),
			clearError: translateClear,
		});
		bus.registerEditorHandlers({ close: editorClose });

		bus.onCardOpen(askCard);
		expect(askClear).toHaveBeenCalledTimes(1);
		expect(editorClose).toHaveBeenCalledTimes(1);
		expect(translateClear).not.toHaveBeenCalled();
	});

	it("clears translate error without closing unrelated ask chrome when opening a translate card", () => {
		const bus = createPdfInteractionBus();
		const askClear = vi.fn();
		const translateClear = vi.fn();
		const editorClose = vi.fn();

		bus.registerAskHandlers({
			clearError: askClear,
			closeChrome: vi.fn(),
		});
		bus.registerTranslateHandlers({
			stopSession: vi.fn(),
			discardUnpinnedOnClose: vi.fn(),
			clearError: translateClear,
		});
		bus.registerEditorHandlers({ close: editorClose });

		bus.onCardOpen(translateCard);
		expect(translateClear).toHaveBeenCalledTimes(1);
		expect(askClear).not.toHaveBeenCalled();
		expect(editorClose).not.toHaveBeenCalled();
	});

	it("routes card close events to the matching cluster and closes the editor", () => {
		const bus = createPdfInteractionBus();
		const stopSession = vi.fn();
		const discardUnpinned = vi.fn();
		const translateClear = vi.fn();
		const askCloseChrome = vi.fn();
		const editorClose = vi.fn();

		bus.registerTranslateHandlers({
			stopSession,
			discardUnpinnedOnClose: discardUnpinned,
			clearError: translateClear,
		});
		bus.registerAskHandlers({
			clearError: vi.fn(),
			closeChrome: askCloseChrome,
		});
		bus.registerEditorHandlers({ close: editorClose });

		bus.onCardClose(askCard);
		expect(askCloseChrome).toHaveBeenCalledWith("ask-1");
		expect(editorClose).toHaveBeenCalledTimes(1);
		expect(discardUnpinned).not.toHaveBeenCalled();

		bus.onCardClose(translateCard);
		expect(translateClear).toHaveBeenCalledTimes(1);
		expect(discardUnpinned).toHaveBeenCalledWith("tr-1");
		expect(editorClose).toHaveBeenCalledTimes(2);

		bus.onCardClose(null);
		expect(editorClose).toHaveBeenCalledTimes(3);

		bus.stopTranslateSession();
		expect(stopSession).toHaveBeenCalledTimes(1);
	});

	it("unregisters safely without clobbering a newer handler registration", () => {
		const bus = createPdfInteractionBus();
		const oldClose = vi.fn();
		const newClose = vi.fn();

		const offOld = bus.registerEditorHandlers({ close: oldClose });
		const offNew = bus.registerEditorHandlers({ close: newClose });

		// Unregistering the superseded handler must not remove the current one.
		offOld();
		bus.onCardClose(null);
		expect(oldClose).not.toHaveBeenCalled();
		expect(newClose).toHaveBeenCalledTimes(1);

		offNew();
		bus.onCardClose(null);
		expect(newClose).toHaveBeenCalledTimes(1);
	});
});
