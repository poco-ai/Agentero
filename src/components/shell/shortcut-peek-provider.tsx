import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { isAnyModalOverlayOpen } from "@/lib/shell/overlay-stack";
import {
	formatShortcut,
	getShortcut,
	type ShortcutId,
	shortcutAnchorAvailable,
} from "@/lib/shell/shortcuts";

/** Where the keycap sits relative to its anchor. */
type PeekSide = "left" | "right" | "below";

type PeekPosition = {
	side: PeekSide;
	rect: DOMRect;
};

type PeekTarget = {
	id: ShortcutId;
	label: string;
} & (PeekPosition | { side: "inline"; anchor: HTMLElement });

const keycapClass =
	"animate-in fade-in-0 inline-flex items-center rounded-(--radius-chip) bg-popover/95 px-1.5 py-0.5 font-medium font-sans text-caption text-popover-foreground leading-none shadow-overlay ring-1 ring-(--hairline-ring) duration-(--motion-duration-micro)";

/**
 * Hold this long before the keycaps appear. A quick ⌘C / ⌘V chord types its
 * key before the timer fires, so command shortcuts never flash the overlay.
 */
const PEEK_DELAY_MS = 120;

/** Rough keycap width, used to flip a badge back inside the window. */
const BADGE_WIDTH = 64;

const IS_MAC =
	typeof navigator !== "undefined" &&
	/Mac|iPhone|iPad|iPod/.test(navigator.platform);
const PEEK_KEY = IS_MAC ? "Meta" : "Control";

/**
 * Collect one keycap per shortcut id from the anchors rendered in this
 * document. The DOM decides availability: a command missing from the current
 * context simply has no anchor, so the overlay cannot advertise a shortcut
 * that would do nothing. User remaps follow the settings cache.
 */
function collectTargets(): PeekTarget[] {
	const seen = new Set<ShortcutId>();
	const targets: PeekTarget[] = [];
	const anchors = document.querySelectorAll<HTMLElement>("[data-shortcut]");
	for (const element of anchors) {
		const id = element.dataset.shortcut as ShortcutId | undefined;
		if (!id || seen.has(id) || !shortcutAnchorAvailable(element)) continue;
		const def = getShortcut(id);
		if (!def) continue;
		const side = element.dataset.shortcutSide;
		seen.add(id);
		const label = formatShortcut(def);
		if (side === "inline") {
			targets.push({ id, label, side, anchor: element });
			continue;
		}
		targets.push({
			id,
			label,
			side: side === "left" || side === "below" ? side : "right",
			rect: element.getBoundingClientRect(),
		});
	}
	return targets;
}

function positionOf(
	target: PeekPosition,
	viewportWidth: number,
): CSSProperties {
	const centerY = target.rect.top + target.rect.height / 2;
	const toTheLeft: CSSProperties = {
		right: viewportWidth - target.rect.left + 5,
		top: centerY,
		transform: "translateY(-50%)",
	};
	if (target.side === "left") return toTheLeft;
	if (target.side === "below") {
		return {
			left: target.rect.left + target.rect.width / 2,
			top: target.rect.bottom + 4,
			transform: "translateX(-50%)",
		};
	}
	if (target.rect.right + BADGE_WIDTH + 8 > viewportWidth) return toTheLeft;
	return {
		left: target.rect.right + 5,
		top: centerY,
		transform: "translateY(-50%)",
	};
}

/**
 * Hold ⌘ (Ctrl on Windows/Linux) to reveal the keycaps of the window-level
 * commands that currently have a visible anchor. The overlay never consumes
 * the keystroke: pressing ⌘T while the keycaps are up still runs the command.
 *
 * Inline keycaps share the button's flex layout so long labels can truncate.
 * Other keycaps float above the window in a portal to `body`.
 */
export function ShortcutPeekProvider({ children }: { children?: ReactNode }) {
	const [targets, setTargets] = useState<PeekTarget[] | null>(null);

	useEffect(() => {
		let timer: number | undefined;
		let modifierDown = false;
		let shown = false;

		const clearTimer = () => {
			if (timer === undefined) return;
			window.clearTimeout(timer);
			timer = undefined;
		};

		const hide = () => {
			clearTimer();
			if (!shown) return;
			shown = false;
			setTargets(null);
		};

		const show = () => {
			if (!modifierDown || isAnyModalOverlayOpen()) return;
			const next = collectTargets();
			if (next.length === 0) return;
			shown = true;
			setTargets(next);
		};

		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === PEEK_KEY) {
				if (event.repeat) return;
				// Only a bare modifier starts the peek: ⌘⇧ chords are commands.
				const otherModifier = IS_MAC
					? event.ctrlKey || event.altKey || event.shiftKey
					: event.metaKey || event.altKey || event.shiftKey;
				modifierDown = true;
				clearTimer();
				if (otherModifier) return;
				timer = window.setTimeout(() => {
					timer = undefined;
					show();
				}, PEEK_DELAY_MS);
				return;
			}
			if (!modifierDown && !shown) return;
			// Any second key means the user is running a command, not looking.
			hide();
		};

		const onKeyUp = (event: KeyboardEvent) => {
			if (event.key !== PEEK_KEY) return;
			modifierDown = false;
			hide();
		};

		const onLeave = () => {
			modifierDown = false;
			hide();
		};

		const onVisibilityChange = () => {
			if (document.visibilityState !== "visible") onLeave();
		};

		const onPointerDown = () => {
			if (shown) hide();
		};

		window.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("keyup", onKeyUp, true);
		window.addEventListener("blur", onLeave);
		window.addEventListener("resize", onLeave);
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("wheel", onPointerDown, {
			capture: true,
			passive: true,
		});
		window.addEventListener("scroll", onPointerDown, true);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			clearTimer();
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("keyup", onKeyUp, true);
			window.removeEventListener("blur", onLeave);
			window.removeEventListener("resize", onLeave);
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("wheel", onPointerDown, true);
			window.removeEventListener("scroll", onPointerDown, true);
			document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, []);

	return (
		<>
			{children}
			{targets
				? createPortal(
						<div
							aria-hidden="true"
							className="pointer-events-none fixed inset-0 z-(--z-peek)"
						>
							{targets.map((target) =>
								target.side === "inline" ? (
									createPortal(
										<span
											aria-hidden="true"
											className={`${keycapClass} pointer-events-none ml-auto shrink-0`}
										>
											{target.label}
										</span>,
										target.anchor,
										target.id,
									)
								) : (
									<span
										key={target.id}
										data-floating-surface=""
										className={`${keycapClass} absolute`}
										style={positionOf(target, window.innerWidth)}
									>
										{target.label}
									</span>
								),
							)}
						</div>,
						document.body,
					)
				: null}
		</>
	);
}
