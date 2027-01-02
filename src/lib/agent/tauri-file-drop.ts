/**
 * Single subscriber hub for Tauri OS file-drag events (composer images,
 * Library PDFs, …). HTML5 DataTransfer is often empty for Finder / Preview
 * / other-app drops on macOS WKWebView; these events carry absolute paths.
 */
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import { isTauri, isWindows } from "@/lib/platform/tauri";

export type TauriFileDropPayload = DragDropEvent;

type Handler = (payload: TauriFileDropPayload) => unknown;

type HandlerRegistration = {
	handler: Handler;
	priority: number;
};

const handlers = new Set<HandlerRegistration>();
let startPromise: Promise<UnlistenFn | null> | null = null;

function dispatch(payload: TauriFileDropPayload): void {
	const ordered = [...handlers].sort((a, b) => b.priority - a.priority);
	for (const registration of ordered) {
		if (registration.handler(payload) === true) break;
	}
}

async function ensureStarted(): Promise<UnlistenFn | null> {
	if (!isTauri()) return null;
	if (startPromise) return startPromise;
	startPromise = (async () => {
		const { getCurrentWindow } = await import("@tauri-apps/api/window");
		return getCurrentWindow().onDragDropEvent((event) => {
			dispatch(event.payload);
		});
	})().catch((error) => {
		startPromise = null;
		console.warn("[agentero] tauri file-drop listen failed", error);
		return null;
	});
	return startPromise;
}

/**
 * Higher-priority handlers run first. Returning `true` claims the payload so
 * lower-priority fallbacks cannot import the same native drop twice.
 */
export function subscribeTauriFileDrop(
	handler: Handler,
	options?: { priority?: number },
): () => void {
	const registration = { handler, priority: options?.priority ?? 0 };
	handlers.add(registration);
	void ensureStarted();
	return () => {
		handlers.delete(registration);
	};
}

function pointInRect(x: number, y: number, rect: DOMRect): boolean {
	return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

export type TauriDropPosition = {
	x: number;
	y: number;
	toLogical?: (factor: number) => { x: number; y: number };
};

/**
 * Resolve a Tauri `DragDropEvent` position into a single CSS-pixel coordinate.
 *
 * Windows WebView2 reports physical pixels (divide by `devicePixelRatio`);
 * macOS/Linux builds normally match CSS pixels already, falling back to
 * scaling only when the raw coordinate lies outside the CSS viewport.
 */
export function tauriDropPointToClient(position: TauriDropPosition): {
	x: number;
	y: number;
} {
	const factor =
		typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
	if (factor === 1) {
		return { x: position.x, y: position.y };
	}
	const outOfCssViewport =
		typeof window !== "undefined" &&
		window.innerWidth > 0 &&
		window.innerHeight > 0 &&
		(position.x > window.innerWidth || position.y > window.innerHeight);
	if (isWindows() || outOfCssViewport) {
		if (typeof position.toLogical === "function") {
			return position.toLogical(factor);
		}
		return { x: position.x / factor, y: position.y / factor };
	}
	return { x: position.x, y: position.y };
}

/**
 * Hit-test a DOMRect against a Tauri `DragDropEvent` position in a single
 * resolved CSS coordinate space (avoiding HiDPI dual-space false positives).
 */
export function isPhysicalPointInRect(
	position: TauriDropPosition,
	rect: DOMRect,
): boolean {
	const { x, y } = tauriDropPointToClient(position);
	return pointInRect(x, y, rect);
}

export function isClientPointInRect(
	x: number,
	y: number,
	rect: DOMRect,
): boolean {
	return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/**
 * Hit-test the first element matching `selector` in physical px (see
 * `isPhysicalPointInRect` for the logical-coordinate fallback).
 */
export function isPhysicalPointInSelector(
	position: Parameters<typeof isPhysicalPointInRect>[0],
	selector: string,
): boolean {
	const el = document.querySelector(selector);
	return (
		el instanceof HTMLElement &&
		isPhysicalPointInRect(position, el.getBoundingClientRect())
	);
}
