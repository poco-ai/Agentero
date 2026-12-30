import type { IDockviewPanelProps } from "dockview-react";
import {
	ArrowLeft,
	ArrowRight,
	ExternalLink,
	Globe,
	RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/shared/empty-state";
import { SidebarBrowserAnnotations } from "@/components/shell/sidebar-browser-annotations";
import { SidebarBrowserCookies } from "@/components/shell/sidebar-browser-cookies";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	commands,
	type SidebarBrowserCommand,
	type SidebarBrowserOverlay,
	type SidebarBrowserState,
} from "@/generated/bindings";
import { useUiStore } from "@/hooks/use-app-stores";
import { useAnyModalOverlayOpen } from "@/hooks/use-overlay-registration";
import { errorText } from "@/lib/core/error";
import { callCommandResult } from "@/lib/platform/ipc";
import { openExternalUrl } from "@/lib/platform/open-external";
import {
	NATIVE_WEBVIEW_OVERLAY_SELECTOR,
	sidebarBrowserUrl,
	supportsSidebarBrowser,
} from "@/lib/web-view/sidebar-browser-url";
import { DOCKVIEW_DRAGGING_CLASS } from "@/lib/workspace/dockview-drag-selection";
import {
	type SidebarPanelParams,
	updateSidebarBrowser,
} from "@/lib/workspace/sidebar-tabs";

async function browserCommand(viewId: string, command: SidebarBrowserCommand) {
	const result = await callCommandResult(() =>
		commands.sidebarBrowserCommand(viewId, command),
	);
	if (result.status === "error") throw new Error(result.error.message);
	return result.data;
}

function samePage(
	previous: SidebarBrowserState | null,
	next: SidebarBrowserState,
) {
	return (
		previous?.url === next.url &&
		previous.title === next.title &&
		previous.loading === next.loading &&
		previous.canGoBack === next.canGoBack &&
		previous.canGoForward === next.canGoForward
	);
}

function boundsFor(element: HTMLElement) {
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
	"[data-radix-popper-content-wrapper] > [data-side]",
].join(", ");

// Radix positions content by translating its parent, often after the first
// render. Watch those elements only, not every style change in the workspace.
function trackFloatingSurfaces(schedule: () => void) {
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
	const measure = (page: NonNullable<ReturnType<typeof boundsFor>>) => {
		const surfaces = Array.from(document.querySelectorAll(FLOATING_SURFACES));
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

function floatingOverlays(
	page: NonNullable<ReturnType<typeof boundsFor>>,
	surfaces: Element[],
	schedule: () => void,
) {
	const overlays: SidebarBrowserOverlay[] = [];
	const add = (node: Element) => {
		const rect = node.getBoundingClientRect();
		if (
			!rect.width ||
			!rect.height ||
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
		const style = getComputedStyle(card);
		if (style.visibility === "hidden" || style.display === "none") return;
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

export function SidebarBrowserPanel({
	api,
	params,
}: IDockviewPanelProps<SidebarPanelParams>) {
	const { t } = useTranslation("app");
	const savedUrl = params.target.kind === "browser" ? params.target.url : null;
	const [url, setUrl] = useState(savedUrl ?? "");
	const [draft, setDraft] = useState<string>();
	const [visible, setVisible] = useState(api.isVisible);
	const [page, setPage] = useState<SidebarBrowserState | null>(null);
	const [error, setError] = useState<string>();
	const [invalidAddress, setInvalidAddress] = useState(false);
	const railOpen = useUiStore(
		(state) => state.rightSidebarOpen || state.rightRailSlidingOut,
	);
	const modalOpen = useAnyModalOverlayOpen();
	const modalOpenRef = useRef(modalOpen);
	const scheduleRef = useRef<(() => void) | null>(null);
	const [backdrop, setBackdrop] = useState<string | null>(null);
	const annotationPreview = useRef<string | null>(null);
	const showAnnotationPreview = useCallback((src: string | null) => {
		annotationPreview.current = src;
		if (src) flushSync(() => setBackdrop(src));
		scheduleRef.current?.();
	}, []);
	useEffect(() => {
		modalOpenRef.current = modalOpen;
		scheduleRef.current?.();
	}, [modalOpen]);
	const content = useRef<HTMLDivElement>(null);
	const address = useRef<HTMLInputElement>(null);
	const lifecycle = useRef(Promise.resolve());
	const submit = useCallback(
		(command: SidebarBrowserCommand) => {
			const task = lifecycle.current.then(() =>
				browserCommand(api.id, command),
			);
			lifecycle.current = task.then(
				() => undefined,
				() => undefined,
			);
			return task;
		},
		[api.id],
	);
	const applyPage = useCallback((state: SidebarBrowserState | null) => {
		if (state) setPage((old) => (samePage(old, state) ? old : state));
	}, []);
	const supported = supportsSidebarBrowser();
	const active = supported && visible && railOpen && Boolean(url) && !error;
	const urlRef = useRef(url);
	urlRef.current = url;

	useEffect(() => {
		const subscription = api.onDidVisibilityChange(({ isVisible }) =>
			setVisible(isVisible),
		);
		return () => subscription.dispose();
	}, [api]);
	useEffect(() => {
		if (savedUrl || !railOpen || !visible) return;
		const frame = requestAnimationFrame(() => {
			if (api.isActive) address.current?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, [api, savedUrl, railOpen, visible]);
	useEffect(
		() => () => {
			if (supported) void submit({ kind: "close" }).catch(() => undefined);
		},
		[submit, supported],
	);

	useEffect(() => {
		if (!active || !content.current) {
			setBackdrop(null);
			return;
		}
		const element = content.current;
		let stopped = false;
		let pending = false;
		let nativeVisible = false;
		let previousBounds = "";
		let previousOverlays = "";
		let previewOverlays = false;
		let frame = 0;
		const hasOverlappingSurface = () => {
			const page = boundsFor(element);
			return page !== null && floating.measure(page).length > 0;
		};
		const obscured = () =>
			Boolean(annotationPreview.current) ||
			modalOpenRef.current ||
			Boolean(document.querySelector(NATIVE_WEBVIEW_OVERLAY_SELECTOR)) ||
			(previewOverlays && hasOverlappingSurface());
		const visibleBounds = () =>
			document.visibilityState !== "hidden" &&
			!document.body.classList.contains(DOCKVIEW_DRAGGING_CLASS) &&
			!document.body.classList.contains("agentero-rail-dragging") &&
			!obscured()
				? boundsFor(element)
				: null;
		const done = () => {
			pending = false;
			if (!stopped) schedule();
		};
		const synchronize = () => {
			frame = 0;
			if (pending) return;
			const bounds = visibleBounds();
			const key = bounds ? JSON.stringify(bounds) : "hidden";
			if (previousBounds === key) {
				if (!bounds || previewOverlays) return;
				const overlays = floating.measure(bounds);
				const mask = overlays.length ? JSON.stringify([bounds, overlays]) : "";
				if (mask === previousOverlays) return;
				pending = true;
				void submit({ kind: "setOverlays", overlays })
					.then(() => {
						previousOverlays = mask;
					})
					.catch(() => {
						// Older hosts and surfaces without clipping still support a full-size preview.
						previewOverlays = true;
					})
					.finally(done);
				return;
			}
			pending = true;
			void (async () => {
				if (
					!bounds &&
					nativeVisible &&
					obscured() &&
					!annotationPreview.current
				) {
					const result = await callCommandResult(() =>
						commands.sidebarBrowserSnapshot(api.id),
					);
					// A missing or undecodable preview must not prevent hiding and restoring the tab.
					if (result.status === "ok" && result.data) {
						const image = new Image();
						image.src = `data:${result.data.mimeType};base64,${result.data.data}`;
						const decoded = await image.decode().then(
							() => true,
							() => false,
						);
						if (decoded && !stopped) flushSync(() => setBackdrop(image.src));
					}
				}
				if (stopped) return;
				const nextBounds = visibleBounds();
				const state = await submit(
					nextBounds
						? { kind: "show", bounds: nextBounds, url: urlRef.current }
						: { kind: "hide" },
				);
				if (stopped) return;
				nativeVisible = Boolean(nextBounds);
				if (!nativeVisible) previousOverlays = "";
				previousBounds = nextBounds ? JSON.stringify(nextBounds) : "hidden";
				applyPage(state);
				if (nextBounds) setBackdrop(null);
			})()
				.catch((failure: unknown) => {
					if (!stopped) setError(errorText(failure));
				})
				.finally(done);
		};
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(synchronize);
		};
		scheduleRef.current = schedule;
		const floating = trackFloatingSurfaces(schedule);
		const resize = new ResizeObserver(schedule);
		resize.observe(element);
		// The rail pins its content width while it slides (see index.css), so
		// this element's own box is stable; track the panel's clip instead or
		// the native web view keeps the pre-slide bounds.
		const rail = element.closest("[data-panel]");
		if (rail) resize.observe(rail);
		const mutations = new MutationObserver(schedule);
		mutations.observe(document.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: [
				"class",
				"data-visible",
				"data-expanded",
				"data-mounted",
				"data-removed",
			],
		});
		window.addEventListener("resize", schedule);
		document.addEventListener("visibilitychange", schedule);
		schedule();
		const poll = setInterval(() => {
			if (pending || !previousBounds || previousBounds === "hidden") return;
			pending = true;
			void submit({ kind: "read" })
				.then((state) => {
					if (!stopped) applyPage(state);
				})
				.catch(() => undefined)
				.finally(done);
		}, 400);
		return () => {
			stopped = true;
			scheduleRef.current = null;
			cancelAnimationFrame(frame);
			clearInterval(poll);
			floating.disconnect();
			resize.disconnect();
			mutations.disconnect();
			window.removeEventListener("resize", schedule);
			document.removeEventListener("visibilitychange", schedule);
			void submit({ kind: "hide" }).catch(() => undefined);
		};
	}, [active, api.id, applyPage, submit]);

	const current = page?.url || url;
	const title = page?.title || (current ? new URL(current).hostname : "");
	useEffect(() => {
		if (current && title) updateSidebarBrowser(api.id, current, title);
	}, [api.id, current, title]);

	const send = (command: SidebarBrowserCommand) => {
		void submit(command)
			.then(applyPage)
			.catch((failure: unknown) => setError(errorText(failure)));
	};

	return (
		<div
			data-sidebar-view={api.id}
			className="flex h-full min-h-0 min-w-0 flex-col bg-background"
		>
			<form
				className="flex min-w-0 shrink-0 items-center gap-0.5 border-b px-1.5 py-1"
				onSubmit={(event) => {
					event.preventDefault();
					const next = sidebarBrowserUrl(draft ?? current, true);
					if (!next) {
						setInvalidAddress(true);
						return;
					}
					if (!supported) {
						openExternalUrl(next);
						return;
					}
					setUrl(next);
					setDraft(undefined);
					setError(undefined);
					if (page) send({ kind: "navigate", url: next });
				}}
			>
				{supported && (
					<>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("sidebarBrowser.back")}
							disabled={!page?.canGoBack}
							onClick={() => send({ kind: "back" })}
						>
							<ArrowLeft aria-hidden />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("sidebarBrowser.forward")}
							disabled={!page?.canGoForward}
							onClick={() => send({ kind: "forward" })}
						>
							<ArrowRight aria-hidden />
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("sidebarBrowser.reload")}
							disabled={!url}
							onClick={() => {
								if (error) {
									setError(undefined);
								} else send({ kind: "reload" });
							}}
						>
							<RefreshCw aria-hidden />
						</Button>
					</>
				)}
				<Input
					ref={address}
					value={draft ?? current}
					onChange={(event) => {
						setDraft(event.target.value);
						setInvalidAddress(false);
					}}
					onFocus={(event) => event.target.select()}
					onBlur={() => {
						setDraft(undefined);
						setInvalidAddress(false);
					}}
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							setDraft(undefined);
							setInvalidAddress(false);
						}
					}}
					aria-label={t("sidebarBrowser.address")}
					placeholder={t("sidebarBrowser.address")}
					aria-invalid={invalidAddress}
					spellCheck={false}
					autoComplete="off"
					className="h-7 flex-1 text-xs"
				/>
				{supported ? (
					<SidebarBrowserAnnotations
						container={content}
						active={visible && railOpen}
						onPreviewChange={showAnnotationPreview}
						viewId={api.id}
						disabled={!page?.url || page.loading}
						prepare={async () => {
							const bounds = content.current && boundsFor(content.current);
							if (!bounds)
								throw new Error(t("sidebarBrowser.annotationFailed"));
							await submit({ kind: "show", bounds, url: current });
						}}
					/>
				) : null}
				{supported ? (
					<SidebarBrowserCookies
						viewId={api.id}
						url={current}
						onReset={() => setPage(null)}
					/>
				) : null}
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					aria-label={t("sidebarBrowser.external")}
					disabled={!current}
					onClick={() => openExternalUrl(current)}
				>
					<ExternalLink aria-hidden />
				</Button>
			</form>
			<div
				ref={content}
				className="relative min-h-0 flex-1 overflow-hidden"
				aria-busy={page?.loading}
			>
				{backdrop ? (
					<img
						src={backdrop}
						alt=""
						aria-hidden
						className="pointer-events-none absolute inset-0 h-full w-full select-none"
					/>
				) : null}
				{(!supported || !url || error) && (
					<EmptyState className="h-full gap-2 px-4 text-center text-sm">
						<Globe className="size-5 text-muted-foreground" aria-hidden />
						<span>
							{error ||
								t(
									supported
										? "sidebarBrowser.address"
										: "sidebarBrowser.desktopOnly",
								)}
						</span>
					</EmptyState>
				)}
			</div>
		</div>
	);
}
