// @vitest-environment happy-dom

/**
 * Native PDF annotations reach the comment rail when they carry a note. The
 * card must show it without offering an editor or a delete button: the PDF
 * file owns the annotation and Agentero never writes it back.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommentCardsLayer } from "@/components/viewer/pdf/layers/comment-cards-layer";
import type { PageAnnotationComment } from "@/components/viewer/pdf/types";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/agent/message", () => ({
	MessageResponse: () => null,
}));
vi.mock("@/components/viewer/pdf/layers/comment-markdown-editor", () => ({
	CommentMarkdownEditor: () =>
		createElement("textarea", { "data-comment-editor": true }),
}));

const nativeNote: PageAnnotationComment = {
	id: "pdfium-native-id",
	pageIndex: 0,
	anchorY: 0.4,
	rects: [{ x: 0.1, y: 0.4, w: 0.3, h: 0.02 }],
	quote: "",
	comment: "note written in Preview",
	color: "yellow",
	kind: "highlight",
	linkAlias: null,
	readOnly: true,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onOpen = vi.fn();
const onDelete = vi.fn();
const noop = () => {};

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		callback(0);
		return 1;
	});
	vi.stubGlobal("cancelAnimationFrame", noop);
	onOpen.mockClear();
	onDelete.mockClear();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(() =>
		root.render(
			createElement(CommentCardsLayer, {
				items: [nativeNote],
				pageWidthPx: 600,
				pageHeightPx: 800,
				editingId: null,
				wikiTarget: null,
				hoveredId: null,
				onOpen,
				onSave: noop,
				onCancel: noop,
				onDelete,
				onCopyLink: noop,
				onCopyEmbed: noop,
				onAddToChat: noop,
				onHover: noop,
				onLeave: noop,
			}),
		),
	);
});

afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("shows a native note without an editor or a delete action", async () => {
	const card = container.querySelector("[data-comment-card]");
	expect(card).not.toBeNull();
	expect(container.querySelector("textarea[data-comment-editor]")).toBeNull();
	expect(
		container.querySelector('button[aria-label="annotations.delete"]'),
	).toBeNull();
	// The note body is not an editing surface for a native annotation.
	expect(card?.querySelector(".cursor-text")).toBeNull();

	const body = card?.querySelector('[role="button"]');
	await act(() =>
		body?.dispatchEvent(
			new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
		),
	);
	expect(onOpen).not.toHaveBeenCalled();
	expect(container.querySelector("textarea[data-comment-editor]")).toBeNull();
});
