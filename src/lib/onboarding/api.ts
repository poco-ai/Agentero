/**
 * Cross-window onboarding request (Settings → main).
 * Settings emits a Tauri event; the main window forces the wizard open.
 */

import {
	emitWindowEvent,
	listenWindowEvent,
	WINDOW_EVENTS,
} from "@/lib/shell/window-events";

export const ONBOARDING_REQUEST_EVENT = WINDOW_EVENTS.onboardingRequest;

/** Settings (or any window): ask main to reopen the first-run wizard. */
export function broadcastOnboardingRequest(): void {
	emitWindowEvent(WINDOW_EVENTS.onboardingRequest);
}

/** Main window only: resolve when the wizard should be force-opened. */
export async function listenOnboardingRequest(
	handler: () => void,
): Promise<() => void> {
	const dispose = listenWindowEvent(WINDOW_EVENTS.onboardingRequest, () => {
		handler();
	});
	await dispose.ready;
	return dispose;
}

export const TOUR_REQUEST_EVENT = WINDOW_EVENTS.tourRequest;

/** Settings (or any window): ask main to replay the feature tour. */
export function broadcastTourRequest(): void {
	emitWindowEvent(WINDOW_EVENTS.tourRequest);
}

/** Main window only: resolve when the feature tour should be replayed. */
export async function listenTourRequest(
	handler: () => void,
): Promise<() => void> {
	const dispose = listenWindowEvent(WINDOW_EVENTS.tourRequest, () => {
		handler();
	});
	await dispose.ready;
	return dispose;
}
