import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocTab } from "@/lib/workspace/tabs/types";
import {
	type PdfDocumentSurface,
	pdfSurfaceForDocument,
	pdfTranslationPaneOpen,
	pdfTranslationSourceId,
	registerPdfDocumentSurface,
	subscribePdfDocumentSurfaces,
} from "@/lib/workspace/viewer/pdf-document-surface";

function tab(patch: Partial<DocTab> & { id: string; path: string }): DocTab {
	return {
		mode: "pdf",
		kind: "paper",
		title: patch.id,
		notesPath: null,
		pdfBytes: null,
		pdfUrl: null,
		loaded: true,
		...patch,
	} as DocTab;
}

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function surface(id: string, tabs: DocTab[]) {
	const listeners = new Set<() => void>();
	const value: PdfDocumentSurface = {
		id,
		tabs: () => tabs,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		openTranslation: vi.fn(),
		closeTranslation: vi.fn(),
	};
	const dispose = registerPdfDocumentSurface(value);
	cleanup.push(dispose);
	return {
		value,
		dispose,
		notify: () => {
			for (const listener of listeners) listener();
		},
	};
}

describe("pdf document surface", () => {
	it("resolves the surface that owns a document across surfaces", () => {
		const rail = surface("rail", [tab({ id: "view-a", path: "/v/papers/a" })]);
		const other = surface("other", [
			tab({ id: "view-b", path: "/v/papers/b" }),
		]);
		expect(pdfSurfaceForDocument("view-a::r3")).toBe(rail.value);
		expect(pdfSurfaceForDocument("view-b")).toBe(other.value);
		expect(pdfSurfaceForDocument("view-missing")).toBeNull();
	});

	it("routes translation source lookup through the owning surface", () => {
		surface("rail", [
			tab({ id: "view-src", path: "/v/papers/a" }),
			tab({
				id: "view-pane",
				path: "/v/papers/a",
				pane: "translation",
				mode: "translation",
			}),
		]);
		expect(pdfTranslationSourceId("view-pane")).toBe("view-src");
		expect(pdfTranslationSourceId("view-src")).toBeNull();
	});

	it("reports the comparison pane for the paper by path and by pane lookup", () => {
		surface("rail", [
			tab({ id: "view-src", path: "/v/papers/a" }),
			tab({
				id: "view-pane",
				path: "/v/papers/a",
				pane: "translation",
				mode: "translation",
			}),
		]);
		expect(pdfTranslationPaneOpen("view-src", "/v/papers/a")).toBe(true);
		expect(pdfTranslationPaneOpen("view-src", "/v/papers/other")).toBe(false);
		expect(pdfTranslationPaneOpen("view-missing", "/v/papers/a")).toBe(false);
		expect(pdfTranslationPaneOpen("view-src", null)).toBe(false);
	});

	it("tracks tab changes on a surface registered after subscription", () => {
		const listener = vi.fn();
		const unsubscribe = subscribePdfDocumentSurfaces(listener);
		cleanup.push(unsubscribe);
		const rail = surface("rail", []);
		expect(listener).toHaveBeenCalledTimes(1);
		rail.notify();
		expect(listener).toHaveBeenCalledTimes(2);
		rail.dispose();
		expect(listener).toHaveBeenCalledTimes(3);
		rail.notify();
		expect(listener).toHaveBeenCalledTimes(3);
	});
});
