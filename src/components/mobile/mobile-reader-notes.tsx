import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { bridgeRpc } from "@/lib/bridge/client";
import { copyTextToClipboard } from "@/lib/core/clipboard";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import { joinVaultPath } from "@/lib/vault/path";

type Snapshot = { content: string; version: string };
type Draft = { content: string; base: Snapshot | null };
type Phase = "loading" | "offline" | "failed" | "saveFailed" | "ready";

// Preserve unsaved edits on a back navigation even when WebKit rejects writes.
const volatileDrafts = new Map<string, Draft | null>();
function isSnapshot(data: unknown): data is Snapshot {
	return (
		!!data &&
		typeof data === "object" &&
		"content" in data &&
		typeof data.content === "string" &&
		"version" in data &&
		typeof data.version === "string" &&
		data.version.length > 0
	);
}

function restore(key: string): Draft | null {
	if (volatileDrafts.has(key)) return volatileDrafts.get(key) ?? null;
	try {
		const draft = JSON.parse(localStorage.getItem(key) ?? "null");
		if (
			draft &&
			typeof draft.content === "string" &&
			(draft.base === null || isSnapshot(draft.base))
		)
			return draft;
	} catch {
		/* The writer reports storage failures. */
	}
	return null;
}

export function notesConflict(draft: Draft | null, remote: Snapshot | null) {
	if (!draft || !remote || draft.content === remote.content) return false;
	// A draft written without a base can only be committed directly into a blank note.
	return draft.base
		? draft.base.version !== remote.version
		: remote.content !== "";
}

export function combineNotes(draft: Draft, remote: Snapshot) {
	// If the phone only appended, carry over just the addition.
	const extra =
		draft.base && draft.content.startsWith(draft.base.content)
			? draft.content.slice(draft.base.content.length)
			: draft.content;
	return [remote.content, extra].filter(Boolean).join("\n\n");
}

export function useMobileNotes({
	paperKey,
	canWrite = true,
	paperPath,
	connected,
}: {
	paperKey: string;
	canWrite?: boolean;
	paperPath: string;
	connected: boolean;
}) {
	const { t } = useTranslation("mobile");
	const path = paperPath
		? joinVaultPath(paperPath, "NOTES.md").replace(/\\/g, "/")
		: "";
	const key = `agentero-note-draft:${paperKey}`;
	const [draft, setDraft] = useState<Draft | null>(() => restore(key));
	const [remote, setRemote] = useState<Snapshot | null>(null);
	const [phase, setPhase] = useState<Phase>(connected ? "loading" : "offline");
	const [revision, setRevision] = useState(0);
	const [saving, setSaving] = useState(false);
	const [storageFailure, setStorageFailure] = useState(volatileDrafts.has(key));
	const generation = useRef(0);
	const inFlight = useRef(false);
	const editor = useRef<HTMLTextAreaElement>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: revision forces a fresh read on retry or conflict.
	useEffect(() => {
		const id = ++generation.current;
		if (!connected || !path) {
			setPhase(connected ? "failed" : "offline");
		} else {
			setPhase("loading");
			void bridgeRpc<Snapshot>("mobile_note_read", { path })
				.then((result) => {
					if (!isSnapshot(result)) throw new Error();
					if (generation.current !== id) return;
					setRemote(result);
					setPhase("ready");
				})
				.catch(() => {
					if (generation.current === id) setPhase("failed");
				});
		}
		return () => {
			generation.current++;
		};
	}, [path, connected, revision]);

	const persist = (next: Draft | null) => {
		setDraft(next);
		try {
			if (next) localStorage.setItem(key, JSON.stringify(next));
			else localStorage.removeItem(key);
			volatileDrafts.delete(key);
			setStorageFailure(false);
		} catch {
			volatileDrafts.set(key, next);
			setStorageFailure(true);
			notifyError(t("readerExtra.noSpace"), { id: "mobile-note-storage" });
		}
	};

	const content = draft?.content ?? remote?.content ?? "";
	const edit = (next: string) => {
		if (inFlight.current) return;
		persist(
			remote && remote.content === next
				? null
				: { content: next, base: draft ? draft.base : remote },
		);
	};
	const conflict = notesConflict(draft, remote);
	const canSave = !!(
		canWrite &&
		connected &&
		path &&
		!saving &&
		phase === "ready" &&
		remote &&
		draft &&
		remote.content !== content &&
		!conflict
	);
	const save = async () => {
		if (!remote || !canSave || inFlight.current) return;
		inFlight.current = true;
		setSaving(true);
		const id = generation.current;
		try {
			const result = await bridgeRpc<Snapshot>("mobile_note_write", {
				path,
				content,
				version: remote.version,
			});
			if (!isSnapshot(result) || result.content !== content) throw new Error();
			if (generation.current !== id) return;
			setRemote(result);
			persist(null);
			notifySuccess(t("readerExtra.saved"));
		} catch (error) {
			if (generation.current !== id) return;
			if (
				error instanceof Error &&
				error.message.includes("mobile_note_conflict")
			) {
				setPhase("loading");
				setRevision((n) => n + 1);
				return;
			}
			setPhase("saveFailed");
			notifyError(t("readerExtra.saveFailed"));
		} finally {
			inFlight.current = false;
			setSaving(false);
		}
	};
	return {
		content,
		edit,
		save,
		canSave,
		editor,
		saving,
		conflict,
		draft,
		remote,
		phase,
		storageFailure,
		reload: () => setRevision((n) => n + 1),
		merge: () => {
			if (!draft || !remote || saving) return;
			persist({ content: combineNotes(draft, remote), base: remote });
			notifySuccess(t("readerExtra.mergeHint"));
		},
	};
}

export function MobileReaderNotes({
	note,
}: {
	note: ReturnType<typeof useMobileNotes>;
}) {
	const { t } = useTranslation("mobile");
	const { phase, remote, draft, saving } = note;
	const dirty = !!draft && draft.content !== remote?.content;
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			<div className="flex shrink-0 items-center gap-2 border-b px-3 text-muted-foreground text-xs">
				<span className="min-w-0 flex-1" role="status">
					{note.storageFailure
						? t("readerExtra.noSpace")
						: phase !== "ready"
							? t(`readerExtra.${phase}`)
							: t(dirty ? "readerExtra.draft" : "readerExtra.saved")}
				</span>
				<Button
					variant="ghost"
					className="min-h-11"
					disabled={saving || phase === "loading" || phase === "offline"}
					onClick={note.reload}
				>
					{t("readerExtra.retry")}
				</Button>
			</div>
			{note.conflict && remote && draft && phase === "ready" && (
				<div className="max-h-[40%] shrink-0 overflow-auto border-b bg-muted/40 p-3 text-sm">
					<p role="alert">{t("readerExtra.conflict")}</p>
					{(
						[
							["desktop", remote],
							["base", draft.base],
						] as const
					).map(
						([label, value]) =>
							value && (
								<details key={label} className="my-1">
									<summary className="py-2 font-medium">
										{t(
											label === "base"
												? "readerExtra.base"
												: "readerExtra.desktop",
										)}
									</summary>
									<pre className="select-text whitespace-pre-wrap break-words">
										{value.content}
									</pre>
								</details>
							),
					)}
					<Button
						disabled={saving}
						variant="outline"
						className="min-h-11"
						onClick={note.merge}
					>
						{t("readerExtra.merge")}
					</Button>
				</div>
			)}
			<Textarea
				ref={note.editor}
				value={note.content}
				readOnly={saving}
				placeholder={t("readerExtra.placeholder")}
				aria-label={t("reader.notes")}
				onChange={(e) => note.edit(e.target.value)}
				className="min-h-0 w-full flex-1 resize-none overflow-y-auto rounded-none border-0 p-4 font-mono text-base leading-6 shadow-none field-sizing-fixed focus-visible:ring-0 md:px-6 md:text-base"
			/>
			<footer className="flex shrink-0 flex-wrap justify-between gap-2 border-t bg-background p-2">
				<Button
					variant="ghost"
					disabled={!note.content}
					className="min-h-11"
					onClick={() =>
						void copyTextToClipboard(note.content, {
							successMessage: t("readerExtra.copied"),
							errorMessage: t("readerExtra.copyFail"),
						})
					}
				>
					{t("readerExtra.copy")}
				</Button>
				<Button
					className="min-h-11"
					disabled={!note.canSave}
					onClick={() => void note.save()}
				>
					{t(saving ? "reader.saving" : "reader.save")}
				</Button>
			</footer>
		</div>
	);
}
