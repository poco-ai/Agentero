import type { SidebarBrowserOverlay } from "@/generated/bindings";

export function browserBounds(element: HTMLElement) {
	const { left, top, right, bottom } = element.getBoundingClientRect();
	const x = Math.ceil(Math.max(0, left));
	const y = Math.ceil(Math.max(0, top));
	const width = Math.floor(Math.min(window.innerWidth, right)) - x;
	const height = Math.floor(Math.min(window.innerHeight, bottom)) - y;
	return width > 0 && height > 0 ? { x, y, width, height } : null;
}

// These surfaces use portals, so they can cross the edge of the browser
// even when their trigger belongs to the PDF, the library or the editor.
const FLOATING_SURFACES = [
	'[data-sonner-toast][data-visible="true"]',
	'[data-slot="popover-content"]',
	'[data-slot="select-content"]',
	'[data-slot="hover-card-content"]',
	'[data-slot="tooltip-content"]',
	'[data-slot="selection-pill"]',
	"[data-selection-menu]",
	"[data-viewport-floating]",
	"[data-floating-surface]",
	"[data-radix-popper-content-wrapper] > [data-side]",
].join(", ");

// PDF preview/selection cards, highlight tools and Agent references are
// portaled independently of Radix. Only the viewport-positioned roots may
// cross into the browser. Inline toolbars and graph inspectors stay local.
const CANDIDATES = [
	FLOATING_SURFACES,
	'[role="dialog"]',
	'[role="toolbar"]',
	'[role="tooltip"]',
	"[data-annotation-ui]",
	".cm-tooltip",
].join(", ");

// Radix positions content by translating its parent, often after the first
// render. Watch those elements only, not every style change in the workspace.
export function trackFloatingSurfaces(schedule: () => void) {
	const resize = new ResizeObserver(schedule);
	const position = new MutationObserver(schedule);
	const options = {
		attributes: true,
		attributeFilter: ["style", "hidden", "data-state"],
	};
	let tracked: Element[] = [];
	const disconnect = () => {
		resize.disconnect();
		position.disconnect();
		tracked = [];
	};
	const measure = (page: NonNullable<ReturnType<typeof browserBounds>>) => {
		const surfaces = Array.from(document.querySelectorAll(CANDIDATES));
		if (
			surfaces.length !== tracked.length ||
			surfaces.some((node, i) => node !== tracked[i])
		) {
			disconnect();
			tracked = surfaces;
			for (const node of surfaces) {
				resize.observe(node);
				position.observe(node, options);
				const parent = node.parentElement;
				if (parent && parent !== document.body)
					position.observe(parent, options);
			}
		}
		return floatingOverlays(page, surfaces, schedule);
	};
	return { measure, disconnect };
}

// getBoundingClientRect ignores clip-path. PDF selection cards reveal from
// a corner and PageClip also crops them to the reading viewport. Limit this
// to the simple CSS inset lengths used by those two components.
function visibleRect(node: Element, style: CSSStyleDeclaration) {
	const box = node.getBoundingClientRect();
	let { left, top, right, bottom } = box;
	function clip(path: string, rect: DOMRect) {
		if (!path?.startsWith("inset(")) return;
		const values = path.slice(6, -1).trim().split(/\s+/);
		if (
			values.length > 4 ||
			!values.every((v) => /^(?:\d*\.)?\d+(?:px|%)?$/.test(v))
		)
			return;
		const [t, r = t, b = t, l = r] = values;
		const px = (v: string, size: number) =>
			Number.parseFloat(v) * (v.endsWith("%") ? size / 100 : 1);
		left = Math.max(left, rect.left + px(l, rect.width));
		top = Math.max(top, rect.top + px(t, rect.height));
		right = Math.min(right, rect.right - px(r, rect.width));
		bottom = Math.min(bottom, rect.bottom - px(b, rect.height));
	}
	clip(style.clipPath, box);
	const parent = node.parentElement;
	if (parent?.style.clipPath)
		clip(parent.style.clipPath, parent.getBoundingClientRect());
	return { left, top, right, bottom };
}

function floatingOverlays(
	page: NonNullable<ReturnType<typeof browserBounds>>,
	surfaces: Element[],
	schedule: () => void,
) {
	const overlays: SidebarBrowserOverlay[] = [];
	const add = (node: Element) => {
		const nodeStyle = getComputedStyle(node);
		const rect = visibleRect(node, nodeStyle);
		if (
			rect.left >= rect.right ||
			rect.top >= rect.bottom ||
			rect.bottom <= page.y ||
			rect.right <= page.x ||
			rect.top >= page.y + page.height ||
			rect.left >= page.x + page.width
		)
			return;
		// Keep the full outline in window coordinates. Clamping to the page
		// would add false rounded corners at its top and left edges.
		const x = Math.max(0, Math.floor(rect.left));
		const y = Math.max(0, Math.floor(rect.top));
		const width = Math.ceil(rect.right) - x;
		const height = Math.ceil(rect.bottom) - y;
		// Sonner leaves the outer list item unstyled for custom notices.
		const card = node.matches('[data-styled="false"]')
			? (node.querySelector("[data-title] > :first-child") ?? node)
			: node;
		const style = card === node ? nodeStyle : getComputedStyle(card);
		if (
			style.visibility === "hidden" ||
			style.display === "none" ||
			// Sonner marks visible stack entries before their opacity transitions.
			(style.opacity === "0" && !node.hasAttribute("data-sonner-toast"))
		)
			return;
		const corner = style.borderTopLeftRadius;
		const value = Number.parseFloat(corner) || 0;
		const edge = Math.min(width, height);
		const radius = Math.min(
			edge / 2,
			corner.endsWith("%") ? (edge * value) / 100 : value,
		);
		overlays.push({ bounds: { x, y, width, height }, radius });
	};
	for (const surface of surfaces) {
		if (surface.closest("[hidden]")) continue;
		if (
			!surface.matches(FLOATING_SURFACES) &&
			getComputedStyle(surface).position !== "fixed"
		)
			continue;
		// Transforms during entry, exit or stacking don't trigger ResizeObserver.
		if (surface.getAnimations?.().some((a) => a.playState === "running")) {
			schedule();
		}
		add(surface);
		const close = surface.querySelector("[data-close-button]");
		if (close) add(close);
	}
	return overlays;
}
