/**
 * Pure Base + Overlay layout projection.
 *
 * Persisted `ChromeLayoutState` holds the user's base preferences; session-only
 * overlays (agentWindow, immersive reading) layer deterministically on top without
 * mutating the underlying persisted chrome state.
 */

import {
	type ChromeLayoutState,
	clampRailPx,
	LEFT_RAIL_LIMITS,
	RIGHT_RAIL_LIMITS,
} from "@/lib/layout/schema";

export type TransientShellOverlays = {
	bottomAgent: { viewId: string; railOpen: boolean } | null;
	immersive: boolean;
	agentWindow: boolean;
	agentWindowLeftOverride: boolean | null;
	agentWindowRightOverride: boolean | null;
	agentWindowRightChanged: boolean;
};

export type EffectiveShellState = {
	leftOpen: boolean;
	leftPx: number;
	rightOpen: boolean;
	rightPx: number;
	dockMaximized: boolean;
	chromeHidden: boolean;
	layoutMode: "agent" | "notes" | "reading" | "custom";
};

export function defaultTransientOverlays(): TransientShellOverlays {
	return {
		bottomAgent: null,
		immersive: false,
		agentWindow: false,
		agentWindowLeftOverride: null,
		agentWindowRightOverride: null,
		agentWindowRightChanged: false,
	};
}

/**
 * Derive the effective shell presentation for the current viewport.
 * Priority: immersive > agentWindow > readingMaximized > base chrome.
 */
export function deriveEffectiveShell(
	chrome: ChromeLayoutState,
	overlays: TransientShellOverlays,
	viewportWidth: number,
): EffectiveShellState {
	const leftPx = clampRailPx(
		chrome.left.widthPx,
		viewportWidth,
		LEFT_RAIL_LIMITS,
	);
	const rightPx = clampRailPx(
		chrome.right.widthPx,
		viewportWidth,
		RIGHT_RAIL_LIMITS,
	);
	const layoutMode: EffectiveShellState["layoutMode"] = chrome.readingMaximized
		? "reading"
		: chrome.activePreset === "none"
			? "custom"
			: chrome.activePreset;

	if (overlays.immersive) {
		return {
			leftOpen: false,
			leftPx,
			rightOpen: false,
			rightPx,
			dockMaximized: true,
			chromeHidden: true,
			layoutMode,
		};
	}

	if (overlays.agentWindow) {
		return {
			leftOpen: overlays.agentWindowLeftOverride ?? true,
			leftPx,
			rightOpen: overlays.agentWindowRightOverride ?? false,
			rightPx,
			dockMaximized: false,
			chromeHidden: false,
			layoutMode,
		};
	}

	if (chrome.readingMaximized) {
		return {
			leftOpen: false,
			leftPx,
			rightOpen: false,
			rightPx,
			dockMaximized: true,
			chromeHidden: false,
			layoutMode,
		};
	}

	return {
		leftOpen: chrome.left.open,
		leftPx,
		rightOpen: overlays.bottomAgent?.railOpen ?? chrome.right.open,
		rightPx,
		dockMaximized: false,
		chromeHidden: false,
		layoutMode,
	};
}
