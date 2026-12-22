/**
 * One-slot undo session for the last reversible vault action (paper move,
 * delete). Surfaced as the Library's bottom-center undo pill with a countdown;
 * ⌘/Ctrl+Z triggers it while the Library tab is active. A newer action
 * replaces the pending one — only the last step is undoable.
 */
import { createStore } from "zustand/vanilla";
import { allowsNativeSelectAll } from "@/lib/platform/native-select-all";

export type VaultUndoEntry = {
	/** Stable identity so the pill restarts its countdown per action. */
	id: number;
	/** Localized summary, e.g. "Moved 3 papers to papers/nlp". */
	label: string;
	undo: () => Promise<void> | void;
	createdAt: number;
	durationMs: number;
};

type UndoStore = {
	entry: VaultUndoEntry | null;
	busy: boolean;
};

export const vaultUndoStore = createStore<UndoStore>(() => ({
	entry: null,
	busy: false,
}));

let nextId = 0;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

export const VAULT_UNDO_DURATION_MS = 8000;

export function offerVaultUndo(
	label: string,
	undo: () => Promise<void> | void,
	durationMs: number = VAULT_UNDO_DURATION_MS,
): void {
	if (expiryTimer) clearTimeout(expiryTimer);
	const entry: VaultUndoEntry = {
		id: ++nextId,
		label,
		undo,
		createdAt: Date.now(),
		durationMs,
	};
	vaultUndoStore.setState({ entry, busy: false });
	expiryTimer = setTimeout(() => {
		expiryTimer = null;
		if (vaultUndoStore.getState().entry?.id === entry.id) dismissVaultUndo();
	}, durationMs);
}

export function dismissVaultUndo(): void {
	if (expiryTimer) {
		clearTimeout(expiryTimer);
		expiryTimer = null;
	}
	vaultUndoStore.setState({ entry: null, busy: false });
}

export async function runVaultUndo(): Promise<void> {
	const { entry, busy } = vaultUndoStore.getState();
	if (!entry || busy) return;
	if (expiryTimer) {
		clearTimeout(expiryTimer);
		expiryTimer = null;
	}
	vaultUndoStore.setState({ busy: true });
	try {
		await entry.undo();
	} finally {
		if (vaultUndoStore.getState().entry?.id === entry.id) dismissVaultUndo();
		else vaultUndoStore.setState({ busy: false });
	}
}

/**
 * ⌘/Ctrl+Z runs the pending undo. Skips text fields and Radix overlays so
 * native text undo and dialog shortcuts keep working.
 */
export function installVaultUndoShortcut(isEnabled: () => boolean): () => void {
	const onKeyDown = (event: KeyboardEvent) => {
		if (
			!(event.metaKey || event.ctrlKey) ||
			event.shiftKey ||
			event.altKey ||
			event.key.toLowerCase() !== "z"
		) {
			return;
		}
		if (!vaultUndoStore.getState().entry || !isEnabled()) return;
		if (allowsNativeSelectAll(event.target)) return;
		if (
			typeof document !== "undefined" &&
			document.querySelector(
				"[data-radix-popper-content-wrapper] [data-state='open'], [role='dialog'][data-state='open'], [role='alertdialog'][data-state='open']",
			)
		) {
			return;
		}
		event.preventDefault();
		void runVaultUndo();
	};
	window.addEventListener("keydown", onKeyDown);
	return () => window.removeEventListener("keydown", onKeyDown);
}
