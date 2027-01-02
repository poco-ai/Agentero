/**
 * Canonical event names for frontend↔frontend Tauri wire events.
 *
 * Pure Tier-1 constants shared by Tier-2 domains (e.g. `onboarding/api.ts`)
 * and Tier-3 window orchestration (`src/lib/shell/window-events.ts`).
 */

export const WINDOW_EVENTS = {
	workspaceActiveChanged: "workspace:active-changed",
	agentSessionHandoff: "agent:session-handoff",
	agentComposerReceipt: "agent:composer-receipt",
	agentFeatureComposerInput: "agent:feature-composer-input",
	onboardingRequest: "onboarding:request",
	tourRequest: "tour:request",
	docTrash: "doc-window:trash",
	docTrashReady: "doc-window:trash-ready",
	docMoveRequest: "doc-window:move-request",
	docMoveResult: "doc-window:move-result",
} as const;
