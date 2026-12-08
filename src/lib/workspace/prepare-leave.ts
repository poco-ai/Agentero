import { accountSurfaceEnabled } from "@/features/account/visibility";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/core/notify";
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
	return hasUnsavedChanges(viewIds, true);
}

async function saveCopy(content: string) {
	try {
		const { save } = await import("@tauri-apps/plugin-dialog");
		const path = await save();
		if (!path) return;
		const { writeTextFile } = await import("@tauri-apps/plugin-fs");
		await writeTextFile(path, content, { createNew: true });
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
	let reported = false;
	for (const id of ids) {
		const md = markdownEditorFor(id);
		const text = textEditorFor(id);
		let draft: string | null | undefined;
		try {
			draft = md?.isDirty() ? md.draft?.() : text?.draft?.();
		} catch {
			continue;
		}
		if (draft == null) continue;
		reported = true;
		notifyError(message, {
			id: `save-blocked-${id}`,
			description:
				text?.path.split(/[\\/]/).pop() ??
				documents().find((tab) => tab.id === id)?.title,
			action:
				md?.undoClear && !md.hasPendingSource() && !draft.trim()
					? {
							label: i18n.t("app:diskConflict.undoClear"),
							onClick: () => {
								if (markdownEditorFor(id) === md) md.undoClear?.();
							},
						}
					: {
							label: i18n.t("app:diskConflict.localCopy"),
							onClick: () => void saveCopy(draft),
						},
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
		if (accountSurfaceEnabled) {
			const { flushCloudCheckouts } = await import(
				"@/lib/writing/cloud/session"
			);
			if (!(await flushCloudCheckouts())) return false;
		}
	}
	return !hasUnsavedChanges(participants(ids));
}

const pending = new Map<string, Promise<boolean>>();

/** Only the caller can commit the transition. A timeout ends the leave
 * request, never the underlying write. A late success cannot close a view. */
export function prepareLeave({ viewIds }: Leave): Promise<boolean> {
	const session = currentVaultSession();
	const key = JSON.stringify([
		session.generation,
		viewIds && [...viewIds].sort(),
	]);
	const existing = pending.get(key);
	if (existing) return existing;
	const remote = !!session.vaultPath && isRemoteVaultHandle(session.vaultPath);
	const request: Promise<boolean> = Promise.resolve().then(async () => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (!session.isActive()) return false;
			const writes = flush(
				viewIds,
				() => session.isActive() && pending.get(key) === request,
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
			if (!ok) reportBlocked(participants(viewIds), remote);
			return ok;
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			pending.delete(key);
		}
	});
	pending.set(key, request);
	return request;
}
