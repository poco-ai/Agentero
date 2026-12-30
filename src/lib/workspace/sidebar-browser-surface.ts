import {
	commands,
	type SidebarBrowserCommand,
	type SidebarBrowserState,
} from "@/generated/bindings";
import { callCommandResult } from "@/lib/platform/ipc";
import {
	browserBounds,
	trackFloatingSurfaces,
} from "@/lib/web-view/sidebar-browser-overlays";
import { NATIVE_WEBVIEW_OVERLAY_SELECTOR } from "@/lib/web-view/sidebar-browser-url";
import { DOCKVIEW_DRAGGING_CLASS } from "@/lib/workspace/dockview-drag-selection";

type BrowserSurface = {
	viewId: string;
	url: () => string;
	modalOpen: () => boolean;
	annotating: () => boolean;
	submit: (
		command: SidebarBrowserCommand,
	) => Promise<SidebarBrowserState | null>;
	page: (state: SidebarBrowserState | null) => void;
	backdrop: (src: string | null) => void;
	error: (failure: unknown) => void;
};

// The native capture can outlive both a menu and its panel. Bound work to
// one request per view, including when the user opens a second menu.
const captures = new Set<string>();

async function captureBackdrop(
	viewId: string,
	current: () => boolean,
	display: (src: string) => void,
) {
	if (captures.has(viewId)) return;
	captures.add(viewId);
	const decode = async () => {
		const result = await callCommandResult(() =>
			commands.sidebarBrowserSnapshot(viewId),
		);
		if (result.status !== "ok" || !result.data || !current()) return;
		const image = new Image();
		image.src = `data:${result.data.mimeType};base64,${result.data.data}`;
		await image.decode();
		if (current()) display(image.src);
	};
	let timer: number | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = window.setTimeout(() => resolve(null), 150);
	});
	try {
		// A modal must take control even if capture is slow. A late result
		// may still fill its backdrop if the same view and menu remain.
		await Promise.race([
			decode().finally(() => captures.delete(viewId)),
			timeout,
		]);
	} catch {
		// A failed screenshot must not block the dialog.
	} finally {
		window.clearTimeout(timer);
	}
}

function blocked() {
	// Radix locks the document for modal popovers and Select. Native children
	// don't inherit pointer-events, even outside the menu.
	return (
		document.body.style.pointerEvents === "none" ||
		Boolean(document.querySelector(NATIVE_WEBVIEW_OVERLAY_SELECTOR))
	);
}

/** Keep position, masks, snapshot fallback and annotation on one serialized
 * path. A late capture must never cover a newer view or the annotation editor. */
export function attachBrowserSurface(
	element: HTMLElement,
	host: BrowserSurface,
) {
	let disposed = false;
	let frame = 0;
	let pending: Promise<void> | null = null;
	let dirty = false;
	let shown: string | undefined;
	let mask = "";
	let previewOnly = false;
	let previewVersion = 0;
	let focused = false;
	let interaction = 0;
	const floating = trackFloatingSurfaces(schedule);

	function layout() {
		if (
			document.visibilityState === "hidden" ||
			document.body.classList.contains(DOCKVIEW_DRAGGING_CLASS) ||
			document.body.classList.contains("agentero-rail-dragging") ||
			host.annotating()
		)
			return "hidden" as const;
		if (host.modalOpen() || blocked()) return "preview" as const;
		const bounds = browserBounds(element);
		if (!bounds) return "hidden" as const;
		const overlays = floating.measure(bounds);
		if (previewOnly && overlays.length) return "preview" as const;
		return { bounds, overlays };
	}

	async function hide() {
		await host.submit({ kind: "hide" });
		focused = false;
		shown = "";
		mask = "";
	}

	async function synchronize(force = false) {
		let next = layout();
		if (next !== "preview") previewVersion++;
		if (typeof next === "string" && shown === "") return;
		if (next === "preview" && shown) {
			const version = ++previewVersion;
			const url = host.url();
			await captureBackdrop(
				host.viewId,
				() =>
					!disposed &&
					version === previewVersion &&
					host.url() === url &&
					layout() === "preview",
				host.backdrop,
			);
			if (disposed) return;
			next = layout();
			// The menu might already be gone, or an annotation might own the cover.
			force = true;
		}
		if (typeof next === "string") return hide();

		previewOnly = false;
		const { bounds, overlays } = next;
		const key = JSON.stringify(bounds);
		if (force || shown !== key) {
			const state = await host.submit({
				kind: "show",
				bounds,
				url: host.url(),
			});
			if (disposed) return;
			shown = key;
			focused = state?.focused ?? false;
			host.page(state);
			if (!host.annotating()) host.backdrop(null);
		}

		// Native clip coordinates depend on the view's bounds. Reapply during
		// resize, even if every frame also had to reposition the child.
		const current = overlays.length ? JSON.stringify([bounds, overlays]) : "";
		if (current === mask) return;
		try {
			await host.submit({ kind: "setOverlays", overlays });
			mask = current;
		} catch {
			if (disposed) return;
			// Retry on the next opening. A failed clear needs a hide/show cycle
			// because the previous native input region could still be installed.
			if (overlays.length) previewOnly = true;
			else await hide();
			schedule();
		}
	}

	function done() {
		pending = null;
		if (dirty) {
			dirty = false;
			schedule();
		}
	}

	function run(force = false) {
		pending = synchronize(force)
			.catch((failure) => {
				shown = undefined;
				if (!disposed) host.error(failure);
			})
			.finally(done);
		return pending;
	}

	function schedule() {
		if (disposed) return;
		if (pending) {
			dirty = true;
			return;
		}
		if (!frame)
			frame = requestAnimationFrame(() => {
				frame = 0;
				if (pending) dirty = true;
				else void run();
			});
	}

	const resize = new ResizeObserver(schedule);
	resize.observe(element);
	// The rail pins the content width while it slides. Its own clip can
	// still move while the content's bounding box stays the same.
	const rail = element.closest("[data-panel]");
	if (rail) resize.observe(rail);
	const mutations = new MutationObserver(schedule);
	const lock = new MutationObserver(schedule);
	lock.observe(document.body, { attributeFilter: ["style"] });
	mutations.observe(document.body, {
		childList: true,
		subtree: true,
		attributeFilter: [
			"class",
			"hidden",
			"inert",
			"aria-modal",
			"role",
			"data-visible",
			"data-expanded",
			"data-mounted",
			"data-removed",
		],
	});
	window.addEventListener("resize", schedule);
	document.addEventListener("visibilitychange", schedule);
	schedule();
	// The native child is a sibling of the workspace webview. A real focus
	// transfer into it never reaches Radix's document-level outside handler.
	// Mirror only that transition on its host, without focusing the DOM
	// (which would steal input from the page) or forwarding page clicks.
	function parentInteraction() {
		focused = false;
		interaction++;
	}
	function childFocus() {
		if (blocked() || host.modalOpen() || host.annotating()) return;
		const active = document.activeElement;
		if (
			active instanceof HTMLElement &&
			active.closest('[data-slot="popover-content"]')
		)
			active.blur();
		element.dispatchEvent(
			new FocusEvent("focusin", { bubbles: true, relatedTarget: active }),
		);
	}
	let reading = false;
	function read() {
		if (reading || pending || !shown) return;
		const before = interaction;
		reading = true;
		void host
			.submit({ kind: "read" })
			.then((state) => {
				if (disposed || !shown || pending || !state) return;
				host.page(state);
				if (interaction === before) {
					if (state.focused && !focused) childFocus();
					focused = state.focused;
				}
				// A cookie reset can rebuild the native view without moving its
				// DOM host. Reinstall any masks lost with the old view.
				if (mask && state.clipped === false) {
					mask = "";
					schedule();
				}
			})
			.catch(() => undefined)
			.finally(() => {
				reading = false;
			});
	}
	window.addEventListener("focus", parentInteraction);
	document.addEventListener("pointerdown", parentInteraction, true);
	window.addEventListener("blur", read);
	const poll = window.setInterval(read, 400);
	return {
		schedule,
		invalidatePreview() {
			previewVersion++;
			if (!host.annotating()) host.backdrop(null);
		},
		async prepareAnnotation() {
			if (pending) await pending;
			if (disposed || typeof layout() === "string") return false;
			await run(true);
			return !disposed && Boolean(shown) && typeof layout() !== "string";
		},
		dispose() {
			disposed = true;
			cancelAnimationFrame(frame);
			window.clearInterval(poll);
			window.removeEventListener("focus", parentInteraction);
			document.removeEventListener("pointerdown", parentInteraction, true);
			window.removeEventListener("blur", read);
			floating.disconnect();
			resize.disconnect();
			lock.disconnect();
			mutations.disconnect();
			window.removeEventListener("resize", schedule);
			document.removeEventListener("visibilitychange", schedule);
			void host.submit({ kind: "hide" }).catch(() => undefined);
		},
	};
}
