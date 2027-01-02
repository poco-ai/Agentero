import {
	ArrowUpRight,
	Check,
	ChevronDown,
	Copy,
	Ellipsis,
	FileCode,
	RefreshCw,
	Undo2,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { bridgeRpc } from "@/lib/bridge/client";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError } from "@/lib/platform/notify";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { computeDiffChanges } from "@/lib/review/cjk-diff";
import { joinVaultPath } from "@/lib/vault/path";
import { MobileSheet } from "./mobile-sheet";
import { noteExcerpts } from "./reader-source";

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
	const { base, content } = draft;
	if (!base) return [remote.content, content].filter(Boolean).join("\n\n");
	if (base.content === remote.content) return content;

	// Apply edits to distinct lines once. If both sides changed the same
	// passage, keep both alternatives in the editable preview.
	const changes = [
		...computeDiffChanges(base.content, remote.content),
		...computeDiffChanges(base.content, content),
	].sort((a, b) => a.rawOldStart - b.rawOldStart || a.rawOldEnd - b.rawOldEnd);
	const lines = base.content.split(/\r?\n/);
	const result: string[] = [];
	let cursor = 0;
	for (const [index, change] of changes.entries()) {
		if (
			change.rawOldStart < cursor ||
			change.rawOldStart === changes[index - 1]?.rawOldStart
		) {
			const both = remote.content.split(/\r?\n/);
			for (const part of computeDiffChanges(
				remote.content,
				content,
			).reverse()) {
				both.splice(
					part.rawOldEnd,
					0,
					...part.afterLines.map((line) => line.text),
				);
			}
			return both.join("\n");
		}
		result.push(
			...lines.slice(cursor, change.rawOldStart),
			...change.afterLines.map((line) => line.text),
		);
		cursor = change.rawOldEnd;
	}
	return [...result, ...lines.slice(cursor)].join("\n");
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
	const key = `${STORAGE_KEYS.mobileNoteDraftPrefix}${paperKey}`;
	const [draft, setDraft] = useState<Draft | null>(() => restore(key));
	const [remote, setRemote] = useState<Snapshot | null>(null);
	const [phase, setPhase] = useState<Phase>(connected ? "loading" : "offline");
	const [revision, setRevision] = useState(0);
	const [undo, setUndo] = useState<Draft | null>(null);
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

	const persist = useCallback(
		(next: Draft | null) => {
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
		},
		[key, t],
	);

	// A write can finish after navigating away. A fresh read confirming
	// identical content should retire the local draft, too.
	useEffect(() => {
		if (phase === "ready" && draft && draft.content === remote?.content)
			persist(null);
	}, [phase, draft, remote, persist]);

	const content = draft?.content ?? remote?.content ?? "";
	const edit = (next: string) => {
		if (inFlight.current) return;
		setUndo(null);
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
			setUndo(null);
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
		canWrite,
		merge: (content: string) => {
			if (!draft || !remote || saving || phase !== "ready") return;
			setUndo(draft);
			persist({ content, base: remote });
		},
		undoMerge: undo
			? () => {
					if (inFlight.current) return;
					persist(undo);
					setUndo(null);
				}
			: null,
	};
}

type Notes = ReturnType<typeof useMobileNotes>;

function NoteConflict({
	draft,
	remote,
	onMerge,
}: {
	draft: Draft;
	remote: Snapshot;
	onMerge: (content: string) => void;
}) {
	const { t } = useTranslation("mobile");
	const [preview, setPreview] = useState<string | null>(null);
	const [changes, setChanges] = useState<ReturnType<typeof computeDiffChanges>>(
		[],
	);
	return (
		<div className="flex shrink-0 items-center gap-3 bg-warning-surface px-4 py-2 text-sm text-warning-ink">
			<p role="alert" className="min-w-0 flex-1">
				{t("readerExtra.conflict")}
			</p>
			<Button
				className="min-h-11 rounded-xl"
				onClick={() => {
					setChanges(computeDiffChanges(remote.content, draft.content));
					setPreview(combineNotes(draft, remote));
				}}
			>
				{t("readerDesign.review")}
			</Button>
			<MobileSheet
				fullScreen
				open={preview !== null}
				onOpenChange={(open) => {
					if (!open) setPreview(null);
				}}
				title={t("readerDesign.review")}
				description={t("readerDesign.previewHint")}
				className="grid-cols-1"
			>
				<section className="space-y-2">
					<div className="flex flex-wrap gap-x-4 font-medium">
						<span>− {t("readerExtra.desktop")}</span>
						<span>+ {t("readerExtra.draft")}</span>
					</div>
					<div className="max-h-[26dvh] select-text overflow-y-auto rounded-xl bg-muted/40">
						{changes.map((change) => (
							<div key={change.index} className="border-b last:border-b-0">
								{change.lines.map((line) => (
									<div
										key={`${line.oldLineNo}-${line.newLineNo}`}
										className={cn(
											"flex gap-2 px-3 py-1 whitespace-pre-wrap [overflow-wrap:anywhere]",
											line.kind === "insert"
												? "bg-success-surface"
												: "bg-destructive/10",
										)}
									>
										<span>{line.kind === "insert" ? "+" : "−"}</span>
										{line.text}
									</div>
								))}
							</div>
						))}
					</div>
					{(
						[
							[t("readerExtra.desktop"), remote],
							[t("readerExtra.draft"), draft],
							[t("readerExtra.base"), draft.base],
						] as const
					).map(
						([label, value]) =>
							value && (
								<details key={label}>
									<summary className="py-3 font-medium">{label}</summary>
									<p className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">
										{value.content}
									</p>
								</details>
							),
					)}
				</section>
				<label htmlFor="reader-merged" className="grid gap-2 font-medium">
					{t("readerDesign.preview")}
					<Textarea
						id="reader-merged"
						value={preview ?? ""}
						onChange={(e) => setPreview(e.currentTarget.value)}
						className="min-h-[24dvh] font-normal text-base leading-relaxed"
					/>
				</label>
				<Button
					disabled={preview === null}
					onClick={() => {
						if (preview === null) return;
						onMerge(preview);
						setPreview(null);
					}}
				>
					{t("readerDesign.apply")}
				</Button>
			</MobileSheet>
		</div>
	);
}

type NoteProps = {
	active: boolean;
	note: Notes;
	title: string;
	version?: string;
	onJump: (page: number) => void;
};

function Excerpt({
	item,
	title,
	version,
	onJump,
}: Omit<NoteProps, "note"> & {
	item: ReturnType<typeof noteExcerpts>[number];
}) {
	const { t } = useTranslation("mobile");
	return (
		<article className="rounded-xl bg-muted/60 px-3">
			<button
				type="button"
				className="flex min-h-11 w-full items-center gap-1 text-left font-medium text-sm"
				onClick={() => onJump(item.page)}
			>
				<span className="truncate">{title}</span>
				<span className="shrink-0">
					· {t("readerExtra.pageLabel", { page: item.page })}
				</span>
				<ArrowUpRight className="ml-auto size-4 shrink-0" />
			</button>
			{item.sha256 && version && item.sha256 !== version && (
				<p role="status" className="pb-2 text-sm">
					{t("readerExtra.olderVersion")}
				</p>
			)}
			<details className="group text-muted-foreground text-sm">
				<summary className="flex min-h-11 list-none items-center justify-between gap-2 pb-2 [&::-webkit-details-marker]:hidden">
					<span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere] group-open:hidden">
						{item.text || t("readerExtra.version")}
					</span>
					<span className="hidden group-open:inline">
						{t("readerExtra.version")}
					</span>
					<ChevronDown className="size-4 shrink-0 group-open:rotate-180" />
				</summary>
				<div className="select-text space-y-2 pb-3 [overflow-wrap:anywhere]">
					<blockquote className="whitespace-pre-wrap text-foreground">
						{item.text}
					</blockquote>
					<p>{item.target}</p>
					{item.sha256 && <p>SHA-256 · {item.sha256}</p>}
				</div>
			</details>
		</article>
	);
}

function NoteEditor({ note, raw, ...source }: NoteProps & { raw: boolean }) {
	const { t } = useTranslation("mobile");
	const { content, editor, edit, saving } = note;
	const quotes = raw ? [] : noteExcerpts(content);
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain p-4">
			{[...quotes, null].map((quote, index) => {
				const start = quotes[index - 1]?.end ?? 0;
				const end = quote?.start ?? content.length;
				// Keep separators around the read-only quote outside the editor.
				const region = content.slice(start, end);
				const leading = start ? (region.match(/^\r?\n\r?\n/)?.[0] ?? "") : "";
				const text = region.slice(leading.length);
				const body = quote ? text.replace(/\r?\n\r?\n$/, "") : text;
				return (
					<Fragment key={start}>
						{(text || !quote) && (
							<Textarea
								ref={quote ? undefined : editor}
								value={body}
								readOnly={saving}
								placeholder={t("readerExtra.placeholder")}
								aria-label={t("reader.notes")}
								onChange={(e) => {
									const separator = start ? leading || "\n\n" : "";
									const tail = quote ? text.slice(body.length) || "\n\n" : "";
									edit(
										content.slice(0, start) +
											separator +
											e.currentTarget.value +
											tail +
											content.slice(end),
									);
								}}
								className={cn(
									"min-h-11 w-full shrink-0 resize-none rounded-none border-0 p-0 text-base leading-relaxed shadow-none dark:bg-transparent",
									raw && "font-mono",
									!quote && "min-h-24 grow",
									!quotes.length &&
										"basis-0 overflow-y-auto field-sizing-fixed",
								)}
							/>
						)}
						{quote && <Excerpt {...source} item={quote} />}
					</Fragment>
				);
			})}
		</div>
	);
}

export function MobileReaderNotes(props: NoteProps) {
	const { active, note } = props;
	const { t } = useTranslation("mobile");
	const { phase, remote, draft, saving, undoMerge } = note;
	const [raw, setRaw] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	useOverlayRegistration("mobile-reader-notes-menu", active && menuOpen, () =>
		setMenuOpen(false),
	);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	const dirty = !!draft && draft.content !== remote?.content;
	const retry = phase === "failed" || phase === "saveFailed";
	const status = note.storageFailure
		? t("readerExtra.noSpace")
		: phase !== "ready"
			? t(`readerExtra.${phase}`)
			: copied
				? t("readerExtra.copied")
				: dirty && !note.canWrite
					? t("readerDesign.localOnly")
					: t(dirty ? "readerExtra.draft" : "readerExtra.saved");
	return (
		<div className="flex h-full min-w-0 flex-col">
			<div
				className={cn(
					"flex shrink-0 items-center gap-1 border-b pr-2 pl-4",
					dirty && note.canWrite && !note.conflict && "py-1",
				)}
			>
				<span
					className={cn(
						"flex min-w-0 flex-1 items-center gap-1 text-muted-foreground text-sm",
						(retry || note.storageFailure) && "text-destructive",
					)}
					role="status"
				>
					{phase === "ready" && !dirty && !note.storageFailure && (
						<Check className="size-4 shrink-0" />
					)}
					{status}
				</span>
				{retry && (
					<Button
						variant="ghost"
						className="size-11 p-0"
						aria-label={t("readerExtra.retry")}
						onClick={note.reload}
					>
						<RefreshCw />
					</Button>
				)}
				<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							className="size-11 p-0"
							aria-label={t("readerDesign.noteActions")}
						>
							<Ellipsis className="size-5" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						className="w-auto min-w-44 rounded-2xl [&_[role=menuitem]]:min-h-11"
					>
						<DropdownMenuItem onSelect={() => setRaw(!raw)}>
							<FileCode />
							{t(raw ? "readerDesign.showQuotes" : "readerDesign.editMarkdown")}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={!note.content}
							onSelect={() =>
								void copyTextToClipboard(note.content, {
									errorMessage: t("readerExtra.copyFail"),
								}).then(setCopied)
							}
						>
							<Copy />
							{t("readerExtra.copy")}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={saving || phase === "loading" || phase === "offline"}
							onSelect={note.reload}
						>
							<RefreshCw />
							{t("readerExtra.retry")}
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				{dirty && note.canWrite && !note.conflict && phase === "ready" && (
					<Button
						className="min-h-11 rounded-xl px-4"
						disabled={!note.canSave}
						onClick={() => void note.save()}
					>
						{t(saving ? "reader.saving" : "reader.save")}
					</Button>
				)}
			</div>
			{note.conflict && remote && draft && phase === "ready" && (
				<NoteConflict draft={draft} remote={remote} onMerge={note.merge} />
			)}
			{undoMerge && (
				<div className="flex shrink-0 items-center gap-2 bg-muted/50 px-4 py-2 text-sm">
					<span className="flex-1">{t("readerExtra.mergeHint")}</span>
					<Button
						disabled={saving}
						variant="ghost"
						className="min-h-11"
						onClick={undoMerge}
					>
						<Undo2 />
						{t("readerDesign.undo")}
					</Button>
				</div>
			)}
			<NoteEditor {...props} raw={raw} />
		</div>
	);
}
