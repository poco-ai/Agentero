/** @vitest-environment happy-dom */

import { act, createElement, Fragment, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ResizableGroup,
	ResizableHandle,
	ResizablePanel,
} from "@/components/ui/resizable";
import { useUiStore } from "@/hooks/use-app-stores";
import {
	RIGHT_SIDEBAR_MAX_RATIO,
	RIGHT_SIDEBAR_MIN_PX,
	SIDEBAR_MAX_RATIO,
	SIDEBAR_MIN_PX,
	useShellLayout,
} from "@/hooks/use-shell-layout";
import {
	CHROME_LAYOUT_WEB_KEY,
	chromeLayoutStore,
	RIGHT_SIDEBAR_DEFAULT_PX,
	resetChromeLayoutStoreForTests,
	SIDEBAR_DEFAULT_PX,
} from "@/lib/layout";
import { layout, setAgentWindowOpen, uiStore } from "@/lib/shell/ui-store";
import { setNotesSplit } from "@/lib/workspace/actions";

vi.mock("@/lib/workspace/actions", () => ({
	setNotesSplit: vi.fn(),
	toggleNotesSplit: vi.fn(),
}));
vi.mock("@/lib/workspace/store", () => ({
	getActiveTabId: () => null,
	getTabs: () => [],
}));

const dock = vi.hoisted(() => ({
	maximized: false,
	maximize: vi.fn(() => true),
	exit: vi.fn(),
	captureGroupSizes: vi.fn(() => ({ restore: vi.fn(), dispose: vi.fn() })),
}));
vi.mock("@/lib/workspace/dock-registry", () => ({
	dockHandle: () => ({
		maximizeActivePanel: () => {
			const ok = dock.maximize();
			dock.maximized = Boolean(ok);
			return Boolean(ok);
		},
		exitMaximizedPanel: () => {
			dock.exit();
			dock.maximized = false;
		},
		isMaximizedPanel: () => dock.maximized,
		captureGroupSizes: dock.captureGroupSizes,
		activatePanel: vi.fn(),
	}),
}));

let currentViewportWidth = 1200;
const resizeObservers: Array<{
	targets: Set<Element>;
	cb: ResizeObserverCallback;
}> = [];

function rect(left: number, width: number, top = 0, height = 800): DOMRect {
	return {
		x: left,
		y: top,
		left,
		top,
		right: left + width,
		bottom: top + height,
		width,
		height,
		toJSON() {
			return this;
		},
	} as DOMRect;
}

function measureGroupChildBox(
	el: HTMLElement,
): { left: number; width: number } | null {
	const group = el.closest("[data-group]");
	if (!group) return null;
	if (el === group) {
		return { left: 0, width: currentViewportWidth };
	}
	const children = [...group.children] as HTMLElement[];
	let sepTotal = 0;
	let flexTotal = 0;
	let nonSepCount = 0;
	const meta = children.map((child) => {
		const isSep = child.hasAttribute("data-separator");
		const sepW = isSep ? (child.className.includes("w-0") ? 0 : 1) : 0;
		const fg = isSep ? 0 : Number.parseFloat(child.style.flexGrow || "0");
		if (isSep) {
			sepTotal += sepW;
		} else {
			nonSepCount += 1;
			flexTotal += Number.isFinite(fg) ? fg : 0;
		}
		return { child, isSep, sepW, fg: Number.isFinite(fg) ? fg : 0 };
	});
	const available = Math.max(0, currentViewportWidth - sepTotal);
	let cursor = 0;
	for (const item of meta) {
		const width = item.isSep
			? item.sepW
			: flexTotal > 0
				? (item.fg / flexTotal) * available
				: nonSepCount > 0
					? available / nonSepCount
					: 0;
		if (item.child === el) {
			return { left: cursor, width };
		}
		cursor += width;
	}
	return null;
}

function triggerResizeObservers(): void {
	for (const obs of resizeObservers) {
		if (obs.targets.size === 0) continue;
		const entries = [...obs.targets].map((target) => {
			const r = target.getBoundingClientRect();
			return {
				target,
				contentRect: r,
				borderBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
				contentBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
			};
		}) as unknown as ResizeObserverEntry[];
		obs.cb(entries, {} as ResizeObserver);
	}
}

function setViewportWidth(width: number): void {
	currentViewportWidth = width;
	Object.defineProperty(window, "innerWidth", {
		configurable: true,
		value: width,
	});
	triggerResizeObservers();
}

async function flushFrames(): Promise<void> {
	for (let i = 0; i < 4; i++) {
		await new Promise((r) => setTimeout(r, 0));
	}
}

let groupMountCount = 0;

function TestShellHarness({ vaultPath }: { vaultPath: string | null }) {
	const shell = useShellLayout(vaultPath);
	const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
	const rightSidebarOpen = useUiStore((s) => s.rightSidebarOpen);
	const initialLeft = useRef(sidebarCollapsed ? 0 : shell.initialLeftPx);
	const initialRight = useRef(rightSidebarOpen ? shell.initialRightPx : 0);

	return createElement(
		ResizableGroup,
		{
			elementRef: (el) => {
				shell.groupElementRef.current = el;
				if (el && !el.dataset.counted) {
					el.dataset.counted = "1";
					groupMountCount += 1;
				}
			},
			orientation: "horizontal",
			onLayoutChanged: (nextLayout, meta) => {
				if (!meta.isUserInteraction) return;
				shell.handleUserLayoutChanged(nextLayout, Boolean(vaultPath));
			},
		},
		vaultPath
			? createElement(
					Fragment,
					null,
					createElement(
						ResizablePanel,
						{
							id: "sidebar",
							panelRef: shell.sidebarPanelRef,
							defaultSize: initialLeft.current,
							minSize: SIDEBAR_MIN_PX,
							maxSize: `${Math.round(SIDEBAR_MAX_RATIO * 100)}%`,
							collapsible: true,
							collapsedSize: 0,
							groupResizeBehavior: "preserve-pixel-size",
						},
						createElement("div", { "data-testid": "left-pane" }),
					),
					createElement(ResizableHandle, {
						disableDoubleClick: true,
						className: sidebarCollapsed
							? "pointer-events-none w-0 opacity-0"
							: "",
						disabled: sidebarCollapsed,
						onDoubleClick: () => shell.resetRailWidth("left"),
						onPointerDown: shell.beginRailDrag,
					}),
				)
			: null,
		createElement(
			ResizablePanel,
			{
				id: "source",
				panelRef: shell.sourcePanelRef,
				minSize: 200,
				collapsible: true,
				collapsedSize: 0,
			},
			createElement("div", { "data-testid": "center-pane" }),
		),
		createElement(ResizableHandle, {
			disableDoubleClick: true,
			className: !rightSidebarOpen ? "pointer-events-none w-0 opacity-0" : "",
			disabled: !rightSidebarOpen,
			onDoubleClick: () => shell.resetRailWidth("right"),
			onPointerDown: shell.beginRailDrag,
		}),
		createElement(
			ResizablePanel,
			{
				id: "right-sidebar",
				panelRef: shell.rightSidebarPanelRef,
				defaultSize: initialRight.current,
				minSize: RIGHT_SIDEBAR_MIN_PX,
				maxSize: `${Math.round(RIGHT_SIDEBAR_MAX_RATIO * 100)}%`,
				collapsible: true,
				collapsedSize: 0,
				groupResizeBehavior: "preserve-pixel-size",
			},
			createElement("div", { "data-testid": "right-pane" }),
		),
	);
}

describe("shell layout integration with real react-resizable-panels", () => {
	let container: HTMLDivElement;
	let root: Root;
	const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
	const origAriaDisabled = Object.getOwnPropertyDescriptor(
		HTMLElement.prototype,
		"ariaDisabled",
	);
	const origOffsetLeft = Object.getOwnPropertyDescriptor(
		HTMLElement.prototype,
		"offsetLeft",
	);
	const origOffsetWidth = Object.getOwnPropertyDescriptor(
		HTMLElement.prototype,
		"offsetWidth",
	);
	const origClientWidth = Object.getOwnPropertyDescriptor(
		HTMLElement.prototype,
		"clientWidth",
	);

	function mountApp(vaultPath: string | null = "/vault") {
		act(() => {
			root.render(createElement(TestShellHarness, { vaultPath }));
		});
	}

	function panelPx(id: string): number {
		const el = container.querySelector<HTMLElement>(`[data-panel][id="${id}"]`);
		if (!el) return -1;
		return Math.round(el.getBoundingClientRect().width);
	}

	beforeEach(() => {
		(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
		groupMountCount = 0;
		dock.maximized = false;
		dock.maximize.mockClear();
		dock.exit.mockClear();
		vi.mocked(setNotesSplit).mockClear();

		const storage = new Map<string, string>();
		vi.stubGlobal("localStorage", {
			getItem: (k: string) => storage.get(k) ?? null,
			setItem: (k: string, v: string) => storage.set(k, v),
			removeItem: (k: string) => storage.delete(k),
		});

		currentViewportWidth = 1200;
		Object.defineProperty(window, "innerWidth", {
			configurable: true,
			value: 1200,
		});
		Object.defineProperty(window, "matchMedia", {
			configurable: true,
			value: () => ({
				matches: true,
				addEventListener: () => {},
				removeEventListener: () => {},
			}),
		});

		resizeObservers.length = 0;
		vi.stubGlobal(
			"ResizeObserver",
			class MockResizeObserver {
				entry: { targets: Set<Element>; cb: ResizeObserverCallback };
				constructor(cb: ResizeObserverCallback) {
					this.entry = { targets: new Set(), cb };
					resizeObservers.push(this.entry);
				}
				observe(el: Element) {
					this.entry.targets.add(el);
				}
				unobserve(el: Element) {
					this.entry.targets.delete(el);
				}
				disconnect() {
					this.entry.targets.clear();
				}
			},
		);

		HTMLElement.prototype.getBoundingClientRect = function () {
			const measured = measureGroupChildBox(this);
			if (measured) return rect(measured.left, measured.width);
			return origGetBCR.call(this);
		};
		Object.defineProperty(HTMLElement.prototype, "ariaDisabled", {
			configurable: true,
			get() {
				return (this as HTMLElement).getAttribute("aria-disabled");
			},
			set(val: string | null) {
				if (val == null) (this as HTMLElement).removeAttribute("aria-disabled");
				else (this as HTMLElement).setAttribute("aria-disabled", String(val));
			},
		});
		Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
			configurable: true,
			get() {
				const measured = measureGroupChildBox(this as HTMLElement);
				return measured ? Math.round(measured.left) : 0;
			},
		});
		Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
			configurable: true,
			get() {
				const measured = measureGroupChildBox(this as HTMLElement);
				return measured ? Math.round(measured.width) : 0;
			},
		});
		Object.defineProperty(HTMLElement.prototype, "clientWidth", {
			configurable: true,
			get() {
				const measured = measureGroupChildBox(this as HTMLElement);
				return measured ? Math.round(measured.width) : 0;
			},
		});

		resetChromeLayoutStoreForTests();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		HTMLElement.prototype.getBoundingClientRect = origGetBCR;
		if (origAriaDisabled) {
			Object.defineProperty(
				HTMLElement.prototype,
				"ariaDisabled",
				origAriaDisabled,
			);
		} else {
			delete (HTMLElement.prototype as { ariaDisabled?: unknown }).ariaDisabled;
		}
		if (origOffsetLeft) {
			Object.defineProperty(
				HTMLElement.prototype,
				"offsetLeft",
				origOffsetLeft,
			);
		}
		if (origOffsetWidth) {
			Object.defineProperty(
				HTMLElement.prototype,
				"offsetWidth",
				origOffsetWidth,
			);
		}
		if (origClientWidth) {
			Object.defineProperty(
				HTMLElement.prototype,
				"clientWidth",
				origClientWidth,
			);
		}
		vi.unstubAllGlobals();
	});

	it("keeps ResizableGroup mounted across right rail open/close toggles (never reactive defaultSize)", async () => {
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});
		expect(groupMountCount).toBe(1);
		expect(panelPx("right-sidebar")).toBe(0);

		await act(async () => {
			layout()?.setRightCollapsed(false);
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(RIGHT_SIDEBAR_DEFAULT_PX);
		expect(groupMountCount).toBe(1);

		await act(async () => {
			layout()?.setRightCollapsed(true);
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(0);
		expect(groupMountCount).toBe(1);
	});

	it("commits right sidebar drag width via pointer events and restores on cold boot", async () => {
		resetChromeLayoutStoreForTests({ right: { open: true, widthPx: 320 } });
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(320);

		const separators =
			container.querySelectorAll<HTMLElement>("[data-separator]");
		const rightHandle = separators[1];
		expect(rightHandle).toBeDefined();
		const startBox = rightHandle.getBoundingClientRect();

		// Drag separator left by 100px -> right sidebar grows from 320px to 420px.
		await act(async () => {
			rightHandle.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					button: 0,
					buttons: 1,
					pointerId: 1,
					clientX: startBox.left,
					clientY: 200,
				}),
			);
			document.dispatchEvent(
				new PointerEvent("pointermove", {
					bubbles: true,
					buttons: 1,
					pointerId: 1,
					clientX: startBox.left - 100,
					clientY: 200,
				}),
			);
			document.dispatchEvent(
				new PointerEvent("pointerup", {
					bubbles: true,
					button: 0,
					buttons: 0,
					pointerId: 1,
					clientX: startBox.left - 100,
					clientY: 200,
				}),
			);
			await flushFrames();
		});

		const persistedPx = chromeLayoutStore.getState().chrome.right.widthPx;
		expect(Math.abs(persistedPx - 420)).toBeLessThanOrEqual(2);
		expect(
			JSON.parse(localStorage.getItem(CHROME_LAYOUT_WEB_KEY) ?? "{}").right
				.widthPx,
		).toBe(persistedPx);

		// Simulate cold restart reading persisted storage.
		act(() => {
			root.unmount();
		});
		root = createRoot(container);
		const saved = JSON.parse(
			localStorage.getItem(CHROME_LAYOUT_WEB_KEY) ?? "{}",
		);
		resetChromeLayoutStoreForTests(saved);
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});
		expect(Math.abs(panelPx("right-sidebar") - 420)).toBeLessThanOrEqual(2);
	});

	it("isolates left handle drag from corrupting right.widthPx", async () => {
		resetChromeLayoutStoreForTests({
			left: { open: true, widthPx: 200 },
			right: { open: true, widthPx: 410 },
			activePreset: "agent",
		});
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});

		const leftHandle =
			container.querySelectorAll<HTMLElement>("[data-separator]")[0];
		const startX = leftHandle.getBoundingClientRect().left;
		await act(async () => {
			leftHandle.dispatchEvent(
				new PointerEvent("pointerdown", {
					bubbles: true,
					button: 0,
					buttons: 1,
					pointerId: 2,
					clientX: startX,
					clientY: 200,
				}),
			);
			document.dispatchEvent(
				new PointerEvent("pointermove", {
					bubbles: true,
					buttons: 1,
					pointerId: 2,
					clientX: startX + 60,
					clientY: 200,
				}),
			);
			document.dispatchEvent(
				new PointerEvent("pointerup", {
					bubbles: true,
					button: 0,
					buttons: 0,
					pointerId: 2,
					clientX: startX + 60,
					clientY: 200,
				}),
			);
			await flushFrames();
		});

		expect(
			Math.abs(chromeLayoutStore.getState().chrome.left.widthPx - 260),
		).toBeLessThanOrEqual(2);
		expect(chromeLayoutStore.getState().chrome.right.widthPx).toBe(410);
		expect(chromeLayoutStore.getState().chrome.activePreset).toBe("agent");
	});

	it("commits keyboard resize using nextLayout ratio without reading stale offsetWidth", async () => {
		resetChromeLayoutStoreForTests({ right: { open: true, widthPx: 320 } });
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});

		const rightHandle =
			container.querySelectorAll<HTMLElement>("[data-separator]")[1];
		await act(async () => {
			rightHandle.focus();
			rightHandle.dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }),
			);
			await flushFrames();
		});

		expect(chromeLayoutStore.getState().chrome.right.widthPx).toBeGreaterThan(
			320,
		);
		expect(
			Math.abs(
				chromeLayoutStore.getState().chrome.right.widthPx -
					panelPx("right-sidebar"),
			),
		).toBeLessThanOrEqual(2);
	});

	it("resets right and left rail widths to true constants on double-click", async () => {
		resetChromeLayoutStoreForTests({
			left: { open: true, widthPx: 290 },
			right: { open: true, widthPx: 470 },
		});
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(470);
		expect(panelPx("sidebar")).toBe(290);

		const [leftHandle, rightHandle] =
			container.querySelectorAll<HTMLElement>("[data-separator]");
		await act(async () => {
			rightHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
			leftHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
			await flushFrames();
		});

		expect(chromeLayoutStore.getState().chrome.right.widthPx).toBe(
			RIGHT_SIDEBAR_DEFAULT_PX,
		);
		expect(chromeLayoutStore.getState().chrome.left.widthPx).toBe(
			SIDEBAR_DEFAULT_PX,
		);
		expect(panelPx("right-sidebar")).toBe(RIGHT_SIDEBAR_DEFAULT_PX);
		expect(panelPx("sidebar")).toBe(SIDEBAR_DEFAULT_PX);
	});

	it("clamps right rail width in narrow viewports without mutating desired width, then restores", async () => {
		resetChromeLayoutStoreForTests({
			left: { open: false, widthPx: 200 },
			right: { open: true, widthPx: 450 },
		});
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(450);

		await act(async () => {
			setViewportWidth(760);
			await flushFrames();
		});
		// 50% of 760 = 380 (759px group minus 1px separator -> 379..380px),
		// without erasing desired 450px.
		expect(Math.abs(panelPx("right-sidebar") - 380)).toBeLessThanOrEqual(1);
		expect(chromeLayoutStore.getState().chrome.right.widthPx).toBe(450);

		await act(async () => {
			setViewportWidth(1200);
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(450);
	});

	it("handles reading, agentWindow, immersive, and welcome->vault transitions without losing right width", async () => {
		resetChromeLayoutStoreForTests({
			left: { open: true, widthPx: 240 },
			right: { open: true, widthPx: 430 },
		});
		// Cold mount on Welcome screen (no vaultPath), then switch to a Vault.
		mountApp(null);
		await act(async () => {
			await flushFrames();
		});
		mountApp("/vault");
		await act(async () => {
			await flushFrames();
		});
		expect(panelPx("sidebar")).toBe(240);
		expect(panelPx("right-sidebar")).toBe(430);

		// Reading toggle maximizes dock & hides both rails, second toggle restores exact widths.
		await act(async () => {
			layout()?.applyLayoutMode("reading");
			await flushFrames();
		});
		expect(uiStore.getState().layoutMode).toBe("reading");
		expect(panelPx("sidebar")).toBe(0);
		expect(panelPx("right-sidebar")).toBe(0);
		expect(dock.maximize).toHaveBeenCalledTimes(1);

		await act(async () => {
			layout()?.applyLayoutMode("reading");
			await flushFrames();
		});
		expect(Math.abs(panelPx("sidebar") - 240)).toBeLessThanOrEqual(1);
		expect(Math.abs(panelPx("right-sidebar") - 430)).toBeLessThanOrEqual(1);
		expect(dock.exit).toHaveBeenCalledTimes(1);

		// Opening right rail while in reading exits reading mode and exits dock maximize.
		await act(async () => {
			layout()?.applyLayoutMode("reading");
			await flushFrames();
		});
		await act(async () => {
			layout()?.setRightCollapsed(false);
			await flushFrames();
		});
		expect(dock.maximized).toBe(false);
		expect(Math.abs(panelPx("right-sidebar") - 430)).toBeLessThanOrEqual(1);

		// Agent window temporarily hides right rail, closing it brings 430px back.
		await act(async () => {
			setAgentWindowOpen(true);
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(0);
		expect(chromeLayoutStore.getState().chrome.right).toEqual({
			open: true,
			widthPx: 430,
		});

		await act(async () => {
			setAgentWindowOpen(false);
			await flushFrames();
		});
		expect(panelPx("right-sidebar")).toBe(430);
	});
});
