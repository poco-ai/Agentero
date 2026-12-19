import {
	getAllWebviewWindows,
	getCurrentWebviewWindow,
} from "@tauri-apps/api/webviewWindow";
import i18n from "@/i18n";
import { isTauri } from "@/lib/platform/tauri";
import {
	emitWindowEventTo,
	listenTargetedWindowEvent,
	WINDOW_EVENTS,
} from "@/lib/shell/window-events";
import { normalizePathKey } from "@/lib/vault/path";
import { currentVaultSession } from "@/lib/vault/store";
import { hasUnsavedChanges, prepareLeave } from "./prepare-leave";
import { getSidebarDocuments } from "./sidebar-documents";
import { getTabs } from "./store";

function under(path: string, roots: string[]) {
	const key = normalizePathKey(path);
	return roots.some((root) => key === root || key.startsWith(`${root}/`));
}

const changing = new Set<string[]>();

export function resourceChanging(path: string) {
	for (const roots of changing) if (under(path, roots)) return true;
	return false;
}

type DocumentState = {
	id: string;
	path: string;
	notesPath?: string | null;
	dirty: boolean;
};
function affectedDocument(doc: DocumentState, roots: string[]) {
	return (
		under(doc.path, roots) || (!!doc.notesPath && under(doc.notesPath, roots))
	);
}

/** A detached document owns its draft outside the workspace store. */
export function startDocTrashTarget(
	read: () => DocumentState | null,
	onRemoved: (clean: boolean) => void,
) {
	const label = getCurrentWebviewWindow().label;
	let hold:
		| {
				requestId: string;
				sourceLabel: string;
				roots: string[];
				viewId: string;
				isActive: () => boolean;
				timer: ReturnType<typeof setTimeout>;
		  }
		| undefined;
	function release() {
		if (!hold) return;
		changing.delete(hold.roots);
		clearTimeout(hold.timer);
		hold = undefined;
	}
	const dispose = listenTargetedWindowEvent(
		WINDOW_EVENTS.docTrash,
		(message) => {
			const { requestId, sourceLabel } = message;
			const doc = read();
			if (message.kind === "finish") {
				if (hold?.requestId !== requestId || hold.sourceLabel !== sourceLabel)
					return;
				const { viewId: id, isActive } = hold;
				release();
				if (
					isActive() &&
					doc?.id === id &&
					affectedDocument(doc, message.moved)
				)
					onRemoved(!doc.dirty && !hasUnsavedChanges([id], true));
				return;
			}

			// No answer while loading. A refusal or timeout cancels the deletion.
			if (!doc) return;
			let accepted = true;
			if (affectedDocument(doc, message.roots)) {
				accepted = !hold && !doc.dirty && !hasUnsavedChanges([doc.id], true);
				if (accepted) {
					changing.add(message.roots);
					hold = {
						requestId,
						sourceLabel,
						roots: message.roots,
						viewId: doc.id,
						isActive: currentVaultSession().isActive,
						timer: setTimeout(release, 60_000),
					};
				}
			}
			void emitWindowEventTo(sourceLabel, WINDOW_EVENTS.docTrashReady, {
				requestId,
				label,
				accepted,
			});
		},
	);
	return () => {
		dispose();
		release();
	};
}

async function documentLabels() {
	return (await getAllWebviewWindows())
		.map((win) => win.label)
		.filter((label) => label.startsWith("doc-"));
}

/** Obtain a response from every detached document, including paper NOTES
 * and descendants of deleted folders. Missing responses fail closed. */
async function reserveDocuments(roots: string[]) {
	if (!isTauri()) return null;
	const labels = await documentLabels();
	if (!labels.length) return null;
	const sourceLabel = getCurrentWebviewWindow().label;
	const requestId = crypto.randomUUID();
	const waiting = new Set(labels);
	const finish = (moved: string[]) =>
		Promise.all(
			labels.map((label) =>
				emitWindowEventTo(label, WINDOW_EVENTS.docTrash, {
					kind: "finish",
					requestId,
					sourceLabel,
					moved,
				}),
			),
		);
	let resolve!: (ok: boolean) => void;
	const result = new Promise<boolean>((done) => {
		resolve = done;
	});
	let listening = true;
	const timer = setTimeout(() => resolve(false), 5000);
	const off = listenTargetedWindowEvent(
		WINDOW_EVENTS.docTrashReady,
		(response) => {
			if (response.requestId !== requestId || !waiting.delete(response.label))
				return;
			if (!response.accepted) resolve(false);
			else if (waiting.size === 0) resolve(true);
		},
	);
	try {
		void off.ready.then(
			() => {
				if (!listening) return;
				for (const label of labels)
					void emitWindowEventTo(label, WINDOW_EVENTS.docTrash, {
						kind: "prepare",
						requestId,
						sourceLabel,
						roots,
					});
			},
			() => resolve(false),
		);
		const remaining = (await result) ? await documentLabels() : [];
		if (
			remaining.length !== labels.length ||
			remaining.some((label) => !labels.includes(label))
		)
			throw new Error(i18n.t("app:diskConflict.leaveBlocked"));
		return finish;
	} catch (error) {
		await finish([]);
		throw error;
	} finally {
		listening = false;
		clearTimeout(timer);
		off();
	}
}

// Keep the leave reservation until the host confirms which files moved.
// New views and edits during the request must survive the commit.
export async function trashOpenResources(
	paths: string[],
	move: () => Promise<string[]>,
	close: (path: string, sidebarIds: string[]) => void,
) {
	const session = currentVaultSession();
	const roots = paths.map(normalizePathKey);
	const affected = (keys: string[]) =>
		[...getTabs(), ...getSidebarDocuments()].filter(
			(tab) =>
				under(tab.path, keys) || (tab.notesPath && under(tab.notesPath, keys)),
		);
	const viewIds = affected(roots).map((tab) => tab.id);
	await prepareLeave({ reason: "close-view", viewIds }, async () => {
		const finish = await reserveDocuments(roots);
		let moved: string[] = [];
		try {
			if (
				!session.isActive() ||
				affected(roots).some((tab) => !viewIds.includes(tab.id)) ||
				hasUnsavedChanges(viewIds)
			)
				return false;
			changing.add(roots);
			moved = await move();
			for (const path of moved) {
				if (!session.isActive()) return false;
				const keys = [normalizePathKey(path)];
				const current = affected(keys);
				if (
					current.some((tab) => !viewIds.includes(tab.id)) ||
					hasUnsavedChanges(current.map((tab) => tab.id))
				)
					continue;
				close(
					path,
					getSidebarDocuments()
						.filter((tab) => under(tab.path, keys))
						.map((tab) => tab.id),
				);
			}
			return true;
		} finally {
			changing.delete(roots);
			await finish?.(moved.map(normalizePathKey));
		}
	});
}
