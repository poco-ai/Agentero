import i18n from "@/i18n";
import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { errorText } from "@/lib/core/error";
import { notifyError, notifyReminder } from "@/lib/platform/notify";
import { flushTexComments } from "@/lib/tex/comment-store";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { currentVaultSession } from "@/lib/vault/store";
import { getSidebarDocuments } from "./sidebar-documents";
import { getTabs } from "./store";
import {
	flushAllTextEditors,
	textEditorFor,
	textEditorIds,
} from "./text-editor-flush";
import {
	markdownEditorFor,
	markdownEditorIds,
} from "./viewer/markdown-editor-registry";

type Leave =
	| { reason: "switch-vault" | "close-window"; viewIds?: never }
	| { reason: "close-view" | "replace-view" | "move-view"; viewIds: string[] };

function documents() {
	return [...getTabs(), ...getSidebarDocuments()];
}

function participants(ids?: string[]) {
	return (
		ids ?? [
			...new Set([
				...markdownEditorIds(),
				...textEditorIds(),
				...documents().map((tab) => tab.id),
			]),
		]
	);
}

export function hasUnsavedChanges(ids: string[], includeShared = false) {
	const tabs = new Map(documents().map((tab) => [tab.id, tab]));
	return ids.some((id) => {
		const md = markdownEditorFor(id);
		const text = textEditorFor(id);
		const tab = tabs.get(id);
		return (
			(md
				? md.isDirty() || md.hasPendingSource()
				: tab?.markdownDirty || tab?.notesDirty) ||
			(text ? (text.isDirty?.() ?? includeShared) : tab?.textDirty)
		);
	});
}

/** Preserve the synchronous close path for clean, non-collaborative views. */
export function needsSave(viewIds: string[]): boolean {
	return overlaps(viewIds) || hasUnsavedChanges(viewIds, true);
}

async function saveCopy(content: string, afterSave: () => void) {
	try {
		const { save } = await import("@tauri-apps/plugin-dialog");
		const path = await save();
		if (!path) return;
		const { writeTextFile } = await import("@tauri-apps/plugin-fs");
		await writeTextFile(path, content, { createNew: true });
		afterSave();
	} catch (error) {
		notifyError(errorText(error));
	}
}

function reportBlocked(ids: string[], remote: boolean) {
	const message = i18n.t(
		remote
			? "app:diskConflict.remoteUncertain"
			: "app:diskConflict.leaveBlocked",
	);
	// Capture the specific draft now. A delayed toast action must never read a
	// different document after a tab has been reused.
	const session = currentVaultSession();
	let reported = false;
	for (const id of ids) {
		const md = markdownEditorFor(id);
		const text = textEditorFor(id);
		const editor = md?.isDirty() ? md : text;
		if (!editor?.isDirty?.() || !editor.discard) continue;
		let draft: string | null | undefined;
		try {
			draft = editor.draft?.();
		} catch {
			continue;
		}
		if (draft == null) continue;
		const name =
			text?.path.split("/").pop() ??
			documents().find((tab) => tab.id === id)?.title ??
			id;
		const discard = async () => {
			// Never let an old reminder discard later keystrokes, a replacement
			// panel or a new session. This restores only this view's local seed.
			try {
				const current = () =>
					session.isActive() &&
					editor ===
						(editor === md ? markdownEditorFor(id) : textEditorFor(id)) &&
					editor.isDirty?.() &&
					editor.draft?.() === draft;
				if (!current()) return;
				const { ask } = await import("@tauri-apps/plugin-dialog");
				if (
					current() &&
					(await ask(i18n.t("app:diskConflict.confirmDiscard", { name }), {
						kind: "warning",
						okLabel: i18n.t("app:diskConflict.discard"),
					})) &&
					current()
				)
					editor.discard?.();
			} catch (error) {
				notifyError(errorText(error));
			}
		};
		reported = true;
		notifyReminder(message, {
			id: `save-blocked-${id}`,
			description: name,
			actionLabel: i18n.t("app:diskConflict.localCopy"),
			onAction: () => void saveCopy(draft, discard),
			dismissLabel: i18n.t("app:diskConflict.discard"),
			onDismiss: discard,
		});
	}
	if (!reported) notifyError(message, { id: "save-blocked" });
}

async function flush(ids: string[] | undefined, active: () => boolean) {
	for (const id of participants(ids)) {
		if (!active()) return false;
		const md = markdownEditorFor(id);
		if (md && (md.isDirty() || md.hasPendingSource()) && !(await md.save()))
			return false;
		if (!active()) return false;
		if (ids) {
			const editor = textEditorFor(id);
			if (editor && !(await editor.flush())) return false;
		}
	}
	if (!ids) {
		if (!active() || !(await flushAllTextEditors()) || !active()) return false;
		if (!(await flushTexComments()) || !active()) return false;
		if (accountSurfaceEnabled) {
			const { flushCloudCheckouts } = await import(
				"@/lib/writing/cloud/session"
			);
			if (!(await flushCloudCheckouts())) return false;
		}
	}
	return !hasUnsavedChanges(participants(ids));
}

type PendingLeave = {
	ids?: string[];
	committing: boolean;
	result: Promise<boolean>;
};
const pending = new Map<string, PendingLeave>();

function overlaps(ids?: string[]) {
	for (const entry of pending.values()) {
		if (!ids || !entry.ids || entry.ids.some((id) => ids.includes(id)))
			return true;
	}
	return false;
}

/** Only the caller can commit the transition. A timeout ends the leave
 * request, never the underlying write. A late success cannot close a view. */
export function prepareLeave(
	{ reason, viewIds }: Leave,
	commit?: () => Promise<boolean>,
): Promise<boolean> {
	const session = currentVaultSession();
	const key = JSON.stringify([
		session.generation,
		reason,
		viewIds && [...viewIds].sort(),
	]);
	const existing = pending.get(key);
	// A completed trash operation may have deliberately retained a dirty view.
	// Its result cannot authorize an independent close of the same view.
	if (existing && !existing.committing && !commit && viewIds)
		return existing.result;
	if (existing || overlaps(viewIds)) return Promise.resolve(false);
	const remote = !!session.vaultPath && isRemoteVaultHandle(session.vaultPath);
	const request: Promise<boolean> = Promise.resolve().then(async () => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (!session.isActive()) return false;
			const writes = flush(
				viewIds,
				() => session.isActive() && pending.get(key)?.result === request,
			).catch(() => false);
			const ok = remote
				? await Promise.race([
						writes,
						new Promise<false>((resolve) => {
							timer = setTimeout(() => resolve(false), 30000);
						}),
					])
				: await writes;
			if (!session.isActive()) return false;
			if (!ok) {
				reportBlocked(participants(viewIds), remote);
				return false;
			}
			// Keep the reservation through asynchronous remote disconnect.
			return commit ? await commit() : true;
		} finally {
			clearTimeout(timer);
			pending.delete(key);
		}
	});
	pending.set(key, { ids: viewIds, committing: !!commit, result: request });
	return request;
}
