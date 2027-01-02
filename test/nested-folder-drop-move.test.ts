// @vitest-environment happy-dom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { platform, listPapersMock } = vi.hoisted(() => ({
	platform: { isWindows: false, isTauri: false },
	listPapersMock: vi.fn(),
}));

vi.mock("react-i18next", async (importOriginal) => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({
		t: (key: string) => key,
	}),
}));

vi.mock("@/lib/platform/tauri", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/platform/tauri")>()),
	isTauri: () => platform.isTauri,
	isWindows: () => platform.isWindows,
}));

vi.mock("@/lib/paper/api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/paper/api")>()),
	listPapers: (...args: unknown[]) => listPapersMock(...args),
}));

import { useLibraryCardDrag } from "@/components/library/hooks/use-library-card-drag";
import {
	type TreeDragDrop,
	useTreeDragDrop,
} from "@/components/sidebar/file-tree/hooks/use-tree-drag-drop";
import { useFileDragOverlay } from "@/hooks/use-file-drag-overlay";
import {
	isPhysicalPointInRect,
	tauriDropPointToClient,
} from "@/lib/agent/tauri-file-drop";
import { stripVaultPrefix, toVaultRelative } from "@/lib/core/path";
import {
	invalidateCatalogRefresh,
	refreshCatalog,
} from "@/lib/paper/catalog-refresh";
import {
	libraryStore,
	remapLibraryPaperPaths,
	setLibraryPapers,
} from "@/lib/paper/library-store";
import type { PaperLibraryRow } from "@/lib/paper/types";
import {
	dataTransferLooksLikePdfs,
	hasPdfExtension,
} from "@/lib/vault/file-accept";
import { resolvePapersParentDir } from "@/lib/vault/paper-folders";
import { normalizePathKey, vaultRelativePath } from "@/lib/vault/path";
import { vaultStore } from "@/lib/vault/store";
import { upsertTreeChild } from "@/lib/vault/tree";
import type { FileNode } from "@/lib/vault/types";
import {
	beginVaultFileDrag,
	clearVaultFileDragPaths,
	endVaultFileDrag,
	VAULT_FILE_DRAG_TYPE,
} from "@/lib/vault/vault-file-drag";
import {
	resolveExplicitDirectoryDestination,
	resolvePasteDestination,
} from "@/lib/workspace/vault-actions";

function dir(path: string, children: FileNode[] = []): FileNode {
	const name = path.replace(/\\/g, "/").split("/").pop() ?? path;
	return { id: path, name, path, kind: "directory", children };
}

function file(path: string): FileNode {
	const name = path.replace(/\\/g, "/").split("/").pop() ?? path;
	return { id: path, name, path, kind: "file" };
}

function makeDropEvent(opts: {
	types: string[];
	text?: string;
	file?: { name: string; type: string; path?: string };
}) {
	const f = opts.file
		? ({
				...opts.file,
				size: 4,
				lastModified: 1,
				arrayBuffer: async () => new ArrayBuffer(4),
			} as unknown as File)
		: null;
	const dt = {
		types: opts.types,
		dropEffect: "none",
		effectAllowed: "all",
		items: { length: 0 },
		files: {
			length: f ? 1 : 0,
			item: (i: number) => (i === 0 ? f : null),
			*[Symbol.iterator]() {
				if (f) yield f;
			},
		},
		getData: (type: string) =>
			type === "text/plain" || type === VAULT_FILE_DRAG_TYPE
				? (opts.text ?? "")
				: "",
		setData: vi.fn(),
	} as unknown as DataTransfer;
	let defaultPrevented = false;
	let propagationStopped = false;
	const event = {
		dataTransfer: dt,
		nativeEvent: { dataTransfer: dt },
		get defaultPrevented() {
			return defaultPrevented;
		},
		get propagationStopped() {
			return propagationStopped;
		},
		preventDefault() {
			defaultPrevented = true;
		},
		stopPropagation() {
			propagationStopped = true;
		},
	};
	return event as unknown as React.DragEvent & {
		defaultPrevented: boolean;
		propagationStopped: boolean;
	};
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	platform.isWindows = false;
	platform.isTauri = false;
	listPapersMock.mockReset();
	clearVaultFileDragPaths();
	endVaultFileDrag();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	clearVaultFileDragPaths();
	endVaultFileDrag();
	libraryStore.setState({ papers: [], paperMetaByRelPath: new Map() });
	invalidateCatalogRefresh();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("Windows path prefix normalization", () => {
	it("strips vault prefix across backslashes, drive-case differences, and verbatim prefixes", () => {
		const vault = "D:\\Research\\Vault";
		const nested =
			"\\\\?\\d:\\Research\\Vault\\papers\\Topic\\Methods\\Review\\";
		expect(stripVaultPrefix(vault, nested)).toBe("papers/Topic/Methods/Review");
		expect(toVaultRelative(vault, nested)).toBe("papers/Topic/Methods/Review");
		expect(vaultRelativePath(vault, nested)).toBe(
			"papers/Topic/Methods/Review",
		);
		expect(normalizePathKey("\\\\?\\D:\\Research\\Vault\\papers\\Topic")).toBe(
			normalizePathKey("d:/Research/Vault/papers/Topic"),
		);
	});

	it("resolves nested papers parent dir under Windows drive-case and verbatim prefixes", () => {
		const vault = "D:\\Vault";
		const nestedDir = "D:\\Vault\\papers\\Topic\\Methods\\Review";
		const tree: FileNode[] = [
			dir("D:\\Vault\\papers", [
				dir("D:\\Vault\\papers\\Topic", [
					dir("D:\\Vault\\papers\\Topic\\Methods", [dir(nestedDir, [])]),
				]),
			]),
		];
		expect(
			resolvePapersParentDir(
				vault,
				`\\\\?\\d:\\Vault\\papers\\Topic\\Methods\\Review`,
				tree,
			),
		).toBe("papers/Topic/Methods/Review");
	});
});

describe("resolveExplicitDirectoryDestination vs resolvePasteDestination", () => {
	it("keeps a 2-level nested folder target even when missing from tree or holding an overview note", () => {
		const vault = "D:\\Vault";
		const nestedTarget = "D:\\Vault\\papers\\topic\\methods\\review";
		// Tree does not yet contain `review`, and `methods` has an overview note.
		const staleTree: FileNode[] = [
			dir("D:\\Vault\\papers", [
				dir("D:\\Vault\\papers\\topic", [
					dir("D:\\Vault\\papers\\topic\\methods", [
						file("D:\\Vault\\papers\\topic\\methods\\NOTES.md"),
					]),
				]),
			]),
		];

		// Paste inference demotes missing nodes to parent; explicit directory target must not.
		expect(
			resolvePasteDestination(vault, staleTree, nestedTarget, [
				"D:\\Vault\\papers\\topic\\paper-1",
			])?.rel,
		).toBe("papers/topic/methods");

		expect(resolveExplicitDirectoryDestination(vault, nestedTarget)).toEqual({
			abs: "D:\\Vault\\papers\\topic\\methods\\review",
			rel: "papers/topic/methods/review",
		});
		expect(
			resolveExplicitDirectoryDestination(
				vault,
				"\\\\?\\d:\\Vault\\papers\\topic\\methods\\review\\",
			),
		).toEqual({
			abs: "D:\\Vault\\papers\\topic\\methods\\review",
			rel: "papers/topic/methods/review",
		});
	});
});

describe("useTreeDragDrop nested folder and Windows DnD behavior", () => {
	it("skips no-op moves on Windows backslash paths and moves into 2-level nested folders", async () => {
		const vault = "D:\\Vault";
		const topicDir = "D:\\Vault\\papers\\topic";
		const methodsDir = "D:\\Vault\\papers\\topic\\methods";
		const reviewDir = "D:\\Vault\\papers\\topic\\methods\\review";
		const existingPaper = "D:\\Vault\\papers\\topic\\paper-a";
		const reviewPaper = "D:\\Vault\\papers\\topic\\methods\\review\\paper-b";
		const nodes: FileNode[] = [
			dir("D:\\Vault\\papers", [
				dir(topicDir, [
					dir(existingPaper, [file(`${existingPaper}\\NOTES.md`)]),
					dir(methodsDir, [
						dir(reviewDir, [
							dir(reviewPaper, [file(`${reviewPaper}\\NOTES.md`)]),
						]),
					]),
				]),
			]),
		];
		const byPath = new Map<string, FileNode>();
		const byPathKey = new Map<string, FileNode>();
		const index = (list: FileNode[]) => {
			for (const n of list) {
				byPath.set(n.path, n);
				byPathKey.set(normalizePathKey(n.path), n);
				if (n.children) index(n.children);
			}
		};
		index(nodes);

		const onDropMove = vi.fn();
		const onDropLocalPdfs = vi.fn();
		let api!: TreeDragDrop;

		function Harness() {
			const ref = useRef<HTMLDivElement | null>(null);
			api = useTreeDragDrop({
				byPath,
				byPathKey,
				relPathForNode: (abs) => toVaultRelative(vault, abs),
				createDraft: null,
				pathsForAction: (p) => [p],
				containerRef: ref,
				onDropMove,
				onDropLocalPdfs,
			});
			return createElement("div", { ref });
		}

		await act(() => root.render(createElement(Harness)));

		// 1. Dropping a paper onto its own parent folder on Windows is a no-op.
		beginVaultFileDrag([existingPaper], "tree");
		const noopEvent = makeDropEvent({
			types: [VAULT_FILE_DRAG_TYPE, "text/plain"],
			text: existingPaper,
		});
		await act(() => api.handleRowDrop(topicDir, noopEvent));
		expect(onDropMove).not.toHaveBeenCalled();
		expect(noopEvent.propagationStopped).toBe(true);

		// 2. Dropping a paper onto the 2-level nested folder targets `reviewDir`.
		beginVaultFileDrag([existingPaper], "tree");
		const moveEvent = makeDropEvent({
			types: [VAULT_FILE_DRAG_TYPE, "text/plain"],
			text: existingPaper,
		});
		await act(() => api.handleRowDrop(reviewDir, moveEvent));
		expect(onDropMove).toHaveBeenCalledWith([existingPaper], reviewDir);

		// 3. Dropping an external PDF onto a paper row inside `reviewDir`
		// routes to `papers/topic/methods/review` and stops propagation.
		const pdfDropOnPaper = makeDropEvent({
			types: ["Files"],
			file: {
				name: "sample.pdf",
				type: "application/pdf",
				path: "D:\\Downloads\\sample.pdf",
			},
		});
		await act(async () => {
			api.handleRowDrop(reviewPaper, pdfDropOnPaper);
			await Promise.resolve();
		});
		expect(pdfDropOnPaper.defaultPrevented).toBe(true);
		expect(pdfDropOnPaper.propagationStopped).toBe(true);
		expect(onDropLocalPdfs).toHaveBeenCalledWith(
			[{ path: "D:/Downloads/sample.pdf", sourceName: "sample.pdf" }],
			"papers/topic/methods/review",
		);
	});
});

describe("useLibraryCardDrag nested folder card drops", () => {
	it("routes external PDF drops on a nested folder card without bubbling to parent scope", async () => {
		const onDropMove = vi.fn();
		const onDropLocalPdfs = vi.fn();
		let dragApi: ReturnType<typeof useLibraryCardDrag>;

		function Harness() {
			dragApi = useLibraryCardDrag({
				enabled: true,
				vaultPath: "D:\\Vault",
				rows: [],
				folders: [
					{
						name: "review",
						path: "papers/topic/methods/review",
						paperCount: 0,
						previews: [],
					},
				],
				selectedKeys: new Set(),
				onDropMove,
				onDropLocalPdfs,
			});
			return createElement("div");
		}

		await act(() => root.render(createElement(Harness)));

		const targetProps = dragApi?.dropTargetProps("papers/topic/methods/review");
		expect(targetProps).toBeDefined();

		const pdfOver = makeDropEvent({
			types: ["Files"],
			file: {
				name: "incoming.pdf",
				type: "application/pdf",
				path: "D:\\Downloads\\incoming.pdf",
			},
		});
		await act(() => targetProps?.onDragOver(pdfOver));
		expect(pdfOver.defaultPrevented).toBe(true);
		expect(pdfOver.propagationStopped).toBe(true);

		const pdfDrop = makeDropEvent({
			types: ["Files"],
			file: {
				name: "incoming.pdf",
				type: "application/pdf",
				path: "D:\\Downloads\\incoming.pdf",
			},
		});
		await act(async () => {
			targetProps?.onDrop(pdfDrop);
			await Promise.resolve();
		});
		expect(pdfDrop.defaultPrevented).toBe(true);
		expect(pdfDrop.propagationStopped).toBe(true);
		expect(onDropLocalPdfs).toHaveBeenCalledWith(
			[{ path: "D:/Downloads/incoming.pdf", sourceName: "incoming.pdf" }],
			"papers/topic/methods/review",
		);
	});

	it("clears the parent full-panel overlay when an HTML5 PDF drag crosses from Library background onto a nested folder card", async () => {
		// Advance past the 1s vault-drag grace window left by earlier tests' `endVaultFileDrag()`.
		const baseNow = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(baseNow + 2000);

		const onDropMove = vi.fn();
		const onDropLocalPdfs = vi.fn();
		const onShellDrop = vi.fn();

		function Harness() {
			const overlay = useFileDragOverlay({
				looksLikeDrag: dataTransferLooksLikePdfs,
				pathsMatch: (paths) => paths.some((p) => hasPdfExtension(p)),
			});
			const dragApi = useLibraryCardDrag({
				enabled: true,
				vaultPath: "D:\\Vault",
				rows: [],
				folders: [
					{
						name: "review",
						path: "papers/topic/methods/review",
						paperCount: 0,
						previews: [],
					},
				],
				selectedKeys: new Set(),
				onDropMove,
				onDropLocalPdfs,
			});
			const folderProps = dragApi?.dropTargetProps(
				"papers/topic/methods/review",
			);
			return createElement(
				"div",
				{
					ref: overlay.shellRef,
					"data-testid": "library-shell",
					"data-overlay-active": String(overlay.isDragOver),
					onDragEnter: overlay.onDragEnter,
					onDragLeave: overlay.onDragLeave,
					onDragOver: overlay.onDragOver,
					onDrop: onShellDrop,
				},
				createElement("div", { "data-testid": "library-bg" }),
				createElement("div", {
					"data-testid": "nested-folder-card",
					...folderProps,
				}),
			);
		}

		await act(() => root.render(createElement(Harness)));

		const shell = container.querySelector<HTMLDivElement>(
			'[data-testid="library-shell"]',
		);
		const bg = container.querySelector<HTMLDivElement>(
			'[data-testid="library-bg"]',
		);
		const folderCard = container.querySelector<HTMLDivElement>(
			'[data-testid="nested-folder-card"]',
		);
		if (!shell || !bg || !folderCard) {
			throw new Error("Expected Library drop test elements to mount");
		}
		shell.getBoundingClientRect = () =>
			({
				left: 0,
				top: 0,
				right: 800,
				bottom: 600,
				width: 800,
				height: 600,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			}) as DOMRect;

		const makeDomPdfDragEvent = (
			type: string,
			opts?: { relatedTarget?: EventTarget | null },
		) => {
			const f = {
				name: "incoming.pdf",
				type: "application/pdf",
				path: "D:\\Downloads\\incoming.pdf",
				size: 4,
				lastModified: 1,
				arrayBuffer: async () => new ArrayBuffer(4),
			} as unknown as File;
			const dt = {
				types: ["Files"],
				dropEffect: "none",
				effectAllowed: "all",
				items: { length: 0 },
				files: {
					length: 1,
					item: (i: number) => (i === 0 ? f : null),
					*[Symbol.iterator]() {
						yield f;
					},
				},
				getData: () => "",
				setData: vi.fn(),
			} as unknown as DataTransfer;
			const ev = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(ev, {
				clientX: { value: 200 },
				clientY: { value: 200 },
				dataTransfer: { value: dt },
				relatedTarget: { value: opts?.relatedTarget ?? null },
			});
			return ev;
		};

		// 1. Drag enters and hovers over the Library background: full-panel overlay activates.
		await act(() => {
			bg.dispatchEvent(makeDomPdfDragEvent("dragenter"));
			bg.dispatchEvent(makeDomPdfDragEvent("dragover"));
		});
		expect(shell.dataset.overlayActive).toBe("true");
		expect(folderCard.dataset.dropActive).toBeUndefined();

		// 2. Drag moves onto the nested folder card inside the shell (relatedTarget stays inside shell,
		// and folder card calls stopPropagation()). Parent overlay must clear while folder card activates.
		await act(() => {
			bg.dispatchEvent(
				makeDomPdfDragEvent("dragleave", { relatedTarget: folderCard }),
			);
			folderCard.dispatchEvent(makeDomPdfDragEvent("dragenter"));
			folderCard.dispatchEvent(makeDomPdfDragEvent("dragover"));
		});
		expect(shell.dataset.overlayActive).toBe("false");
		expect(folderCard.dataset.dropActive).toBe("true");

		// 3. Dropping on the folder card routes to the nested folder without bubbling to shell.
		await act(async () => {
			folderCard.dispatchEvent(makeDomPdfDragEvent("drop"));
			await Promise.resolve();
		});
		expect(onShellDrop).not.toHaveBeenCalled();
		expect(onDropLocalPdfs).toHaveBeenCalledWith(
			[{ path: "D:/Downloads/incoming.pdf", sourceName: "incoming.pdf" }],
			"papers/topic/methods/review",
		);
		expect(shell.dataset.overlayActive).toBe("false");
	});
});

describe("HiDPI single-space Tauri drop hit-testing", () => {
	it("scales physical Windows coordinates once so only the true row matches", () => {
		platform.isWindows = true;
		Object.defineProperty(window, "devicePixelRatio", {
			configurable: true,
			value: 1.5,
		});
		const rowAt300 = {
			left: 0,
			right: 240,
			top: 286,
			bottom: 314,
		} as DOMRect;
		const rowAt450 = {
			left: 0,
			right: 240,
			top: 436,
			bottom: 464,
		} as DOMRect;

		// Physical (150, 450) at 150% DPI is CSS (100, 300).
		expect(tauriDropPointToClient({ x: 150, y: 450 })).toEqual({
			x: 100,
			y: 300,
		});
		expect(isPhysicalPointInRect({ x: 150, y: 450 }, rowAt300)).toBe(true);
		expect(isPhysicalPointInRect({ x: 150, y: 450 }, rowAt450)).toBe(false);
	});
});

describe("tree sorting and transient library visibility guards", () => {
	it("keeps children sorted in upsertTreeChild", () => {
		const initial: FileNode[] = [
			dir("/v/papers", [
				dir("/v/papers/topic-10", []),
				dir("/v/papers/topic-2", []),
			]),
		];
		const updated = upsertTreeChild(
			initial,
			"/v/papers",
			dir("/v/papers/topic-1", []),
		);
		expect(updated[0]?.children?.map((n) => n.name)).toEqual([
			"topic-1",
			"topic-2",
			"topic-10",
		]);
	});

	it("optimistically remaps moved paper paths in libraryStore", () => {
		const paper = (path: string, id: string): PaperLibraryRow =>
			({
				id,
				path,
				type: "pdf",
				title: id,
				authors: [],
				tags: [],
				status: "completed",
				is_read: false,
				added_at: "2026-01-01T00:00:00.000Z",
				updated_at: "2026-01-01T00:00:00.000Z",
			}) as PaperLibraryRow;

		setLibraryPapers([
			paper("papers/topic/paper-1", "paper-1"),
			paper("papers/topic/other", "other"),
		]);
		remapLibraryPaperPaths(
			"papers/topic/paper-1",
			"papers/topic/methods/review/paper-1",
		);
		expect(libraryStore.getState().papers.map((p) => p.path)).toEqual([
			"papers/topic/methods/review/paper-1",
			"papers/topic/other",
		]);
	});

	it("retains existing Library rows when a foreground catalog refresh fails transiently", async () => {
		vaultStore.setState({ vaultPath: "/v" });
		const publish = vi.fn();
		listPapersMock.mockRejectedValueOnce(new Error("database is locked"));
		await refreshCatalog("/v", "list", publish);
		expect(publish).not.toHaveBeenCalled();
	});
});
