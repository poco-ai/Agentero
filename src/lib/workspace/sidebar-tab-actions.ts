import { reviewStore, type SidebarDiffRequest } from "@/lib/review/store";
import { uiStore } from "@/lib/shell/ui-store";
import { currentSidebarPaperNotes } from "@/lib/workspace/sidebar-files";
import {
	activeSidebarViewId,
	closeSidebarTab,
	cycleSidebarTab,
	openOrActivateSidebarTarget,
} from "@/lib/workspace/sidebar-tabs";

const WORKSPACE_VIEW = "[data-workspace-view]";
const RIGHT_SIDEBAR = "[data-right-sidebar]";
let lastWorkspaceViewId: string | undefined;
let rightSidebarFocused: boolean | undefined;

export function trackSidebarTabInteraction() {
	const remember = (event: Event) => {
		if (!(event.target instanceof Element)) return;
		rightSidebarFocused = Boolean(event.target.closest(RIGHT_SIDEBAR));
		const workspaceView = event.target.closest<HTMLElement>(WORKSPACE_VIEW);
		if (workspaceView)
			lastWorkspaceViewId = workspaceView.dataset.workspaceView;
	};
	document.addEventListener("pointerdown", remember, true);
	document.addEventListener("focusin", remember, true);
	return () => {
		document.removeEventListener("pointerdown", remember, true);
		document.removeEventListener("focusin", remember, true);
		lastWorkspaceViewId = undefined;
		rightSidebarFocused = undefined;
	};
}

export function sidebarLauncherNotesPath() {
	if (uiStore.getState().agentWindowOpen) return;
	const focused = document.activeElement?.closest<HTMLElement>(WORKSPACE_VIEW);
	return currentSidebarPaperNotes(
		lastWorkspaceViewId ?? focused?.dataset.workspaceView,
	);
}

export function newSidebarTab(): void {
	if (uiStore.getState().immersiveReading) return;
	void openOrActivateSidebarTarget(
		{
			kind: "launcher",
			notesPath: sidebarLauncherNotesPath() ?? null,
			focusSearch: true,
		},
		{
			onOpen: () => {
				rightSidebarFocused = true;
				document
					.querySelector<HTMLElement>(RIGHT_SIDEBAR)
					?.focus({ preventScroll: true });
			},
		},
	);
}

function isRightSidebarFocused(browserFocused: boolean): boolean {
	const active = document.activeElement;
	const sidebar = active?.closest(RIGHT_SIDEBAR);
	return (
		uiStore.getState().rightSidebarOpen &&
		(browserFocused ||
			Boolean(
				active instanceof HTMLIFrameElement
					? sidebar
					: (rightSidebarFocused ?? sidebar),
			))
	);
}

export function cycleFocusedSidebarTab(
	delta: -1 | 1,
	browserFocused = false,
): boolean {
	if (!isRightSidebarFocused(browserFocused)) return false;
	rightSidebarFocused = true;
	cycleSidebarTab(delta);
	return true;
}

export function closeFocusedSidebarTab(browserFocused = false): boolean {
	if (!uiStore.getState().rightSidebarOpen) return false;
	if (!isRightSidebarFocused(browserFocused)) return false;
	const viewId = activeSidebarViewId();
	if (!viewId) return false;
	void closeSidebarTab(viewId);
	return true;
}

let diffRequestNonce = 0;
/**
 * Open or expand the right sidebar, activate the `files` panel, and request
 * that `relPath` open directly in Diff view (highlighted in Changes).
 */
export function openFileInSidebarDiff(
	relPath: string,
	opts?: Omit<SidebarDiffRequest, "nonce" | "relPath">,
): void {
	const nonce = ++diffRequestNonce;
	reviewStore.setState({
		pendingDiffRequest: {
			relPath,
			status: opts?.status ?? null,
			beforeSnapshotId: opts?.beforeSnapshotId ?? null,
			afterSnapshotId: opts?.afterSnapshotId ?? null,
			focusChangesTab: opts?.focusChangesTab ?? true,
			nonce,
		},
	});
	void openOrActivateSidebarTarget({ kind: "files" });
}
