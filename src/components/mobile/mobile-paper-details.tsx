import { BookOpen, Copy, Download, Minus, Plus, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { bridgeRpc } from "@/lib/bridge/client";
import { prepareBridgePaperPdf } from "@/lib/bridge/pdf";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import {
	paperRemoteAssetsFromMetadata,
	resolveRemoteUrl,
} from "@/lib/paper/media";
import {
	isEditablePaperTag,
	tagName,
	visiblePaperTags,
} from "@/lib/paper/tags";
import type { PaperMetadata, PaperTagInput } from "@/lib/paper/types";
import { tagChipStyle } from "@/lib/ui/tag-colors";
import type { LibraryState } from "./hooks/use-mobile-papers";
import { type PinnedPaper, removePin, savePin } from "./offline-library";

type Change = { isRead: boolean } | { tags: PaperTagInput[] };

export async function editPaper(
	paper: PaperMetadata,
	change: Change,
	signal: AbortSignal,
) {
	const path = paper.path;
	const current = await bridgeRpc<PaperMetadata>("paper_get", { path });
	signal.throwIfAborted();
	const tags = "tags" in change;
	// Also check before sending for hosts without conditional updates.
	if (
		current.id !== paper.id ||
		(tags
			? JSON.stringify(current.tags) !== JSON.stringify(paper.tags)
			: current.is_read !== paper.is_read)
	)
		throw new Error("paper_conflict");
	return bridgeRpc<PaperMetadata>(
		tags ? "paper_set_tags" : "paper_set_is_read",
		{
			path,
			expectedId: paper.id,
			...change,
			...(tags
				? { expectedTags: current.tags }
				: { expectedIsRead: current.is_read }),
		},
	);
}

export function MobilePaperDetails({
	initial,
	scope,
	connected,
	canWrite = true,
	libraryState,
	pin,
	onOpen,
	onClose,
}: {
	initial: PaperMetadata;
	scope: string;
	connected: boolean;
	canWrite?: boolean;
	libraryState: LibraryState;
	pin?: PinnedPaper;
	onOpen: (paper: PaperMetadata) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("mobile");
	const [paper, setPaper] = useState(initial);
	const [undo, setUndo] = useState<Change | null>(null);
	const [tag, setTag] = useState("");
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<number | null>(null);
	const [error, setError] = useState("");
	const task = useRef<AbortController | null>(null);
	useEffect(() => () => task.current?.abort(), []);
	const assets = paperRemoteAssetsFromMetadata(paper);
	const source =
		assets.htmlUrl ?? resolveRemoteUrl(paper.source_url) ?? assets.pdfUrl;
	const copy = async (text: string) => {
		try {
			await navigator.clipboard.writeText(text);
			notifySuccess(t("shelf.copied"));
		} catch {
			notifyError(t("shelf.copyFailed"));
		}
	};
	const run = async (
		action: (signal: AbortSignal) => Promise<void>,
		fallback: string,
	) => {
		if (task.current) return;
		const controller = new AbortController();
		task.current = controller;
		setBusy(true);
		setError("");
		try {
			await action(controller.signal);
		} catch (e) {
			if (!controller.signal.aborted) {
				const conflict =
					e instanceof Error && e.message.includes("paper_conflict");
				if (conflict) void libraryState.refresh();
				setError(conflict ? t("shelf.conflict") : fallback);
			}
		} finally {
			setBusy(false);
			task.current = null;
			setProgress(null);
		}
	};
	const edit = (change: Change, reverse = false) =>
		run(async (signal) => {
			const updated = await editPaper(paper, change, signal);
			signal.throwIfAborted();
			setUndo(
				reverse
					? null
					: "tags" in change
						? { tags: paper.tags }
						: { isRead: paper.is_read },
			);
			setPaper(updated);
			setTag("");
			libraryState.onChange(updated);
		}, t("shelf.editFailed"));
	const download = (remote: boolean) =>
		run(async (signal) => {
			setProgress(0);
			let blob: Blob;
			let sha256: string | undefined;
			let pdfPath: string | undefined;
			if (remote && assets.pdfUrl) {
				const res = await fetch(assets.pdfUrl, { signal, cache: "reload" });
				if (!res.ok) throw new Error();
				blob = await res.blob();
			} else {
				const verified = await bridgeRpc<PaperMetadata>("paper_get", {
					path: paper.path,
				});
				signal.throwIfAborted();
				if (verified.id !== paper.id) throw new Error("paper_conflict");
				const prepared = await prepareBridgePaperPdf(paper.path, signal, scope);
				blob =
					prepared.cached ??
					(await prepared.download(({ loaded, total }) =>
						setProgress(Math.round((100 * loaded) / total)),
					));
				pdfPath = prepared.file.path;
				sha256 = prepared.file.sha256;
			}
			signal.throwIfAborted();
			if (!(await blob.slice(0, 1024).text()).includes("%PDF-"))
				throw new Error();
			// WebKit can stall an IndexedDB transaction storing a Blob. Persist the verified bytes.
			const buffer = await blob.arrayBuffer();
			if (globalThis.crypto?.subtle) {
				const bytes = await crypto.subtle.digest("SHA-256", buffer);
				const digest = Array.from(new Uint8Array(bytes), (n) =>
					n.toString(16).padStart(2, "0"),
				).join("");
				if (sha256 && digest !== sha256) throw new Error();
				sha256 = digest;
			}
			const next: PinnedPaper = {
				paper,
				source: remote ? "remote" : "bridge",
				pinnedAt: Date.now(),
				size: blob.size,
				sha256,
				pdfPath,
			};
			await savePin(scope, next, buffer, signal);
			libraryState.onPin(paper.id, next);
		}, t("shelf.downloadFailed"));
	const remove = () =>
		run(async () => {
			await removePin(scope, paper.id);
			libraryState.onPin(paper.id);
		}, t("shelf.removeFailed"));
	const editable = canWrite && connected && !!paper.path && !busy;
	return (
		<Dialog
			open
			onOpenChange={(value) => {
				if (!value) onClose();
			}}
		>
			<DialogContent
				onOpenAutoFocus={(e) => e.preventDefault()}
				className="max-h-[80dvh] overflow-y-auto break-words sm:max-w-lg"
				onTouchStart={(e) => e.stopPropagation()}
			>
				<div className="min-w-0 space-y-2 pr-6">
					<DialogTitle className="select-text leading-snug">
						{paper.title}
					</DialogTitle>
					<DialogDescription className="select-text">
						{[paper.authors.join(", "), paper.publication, paper.year]
							.filter(Boolean)
							.join(" · ")}
					</DialogDescription>
				</div>
				<Button
					disabled={busy}
					onClick={() => onOpen(paper)}
					className="min-h-11"
				>
					<BookOpen />
					{t("shelf.open")}
				</Button>
				{error && (
					<p role="alert" className="text-destructive">
						{error}
					</p>
				)}
				{pin && (
					<p className="text-muted-foreground">
						{t(
							pin.source === "bridge"
								? "shelf.desktopCopy"
								: "shelf.externalCopy",
						)}{" "}
						· {(pin.size / 1048576).toFixed(1)} MiB ·{" "}
						{new Date(pin.pinnedAt).toLocaleDateString()}
					</p>
				)}
				{progress !== null ? (
					<div className="flex items-center gap-2">
						<progress
							className="min-w-0 flex-1"
							max="100"
							value={progress || undefined}
						/>
						<Button variant="outline" onClick={() => task.current?.abort()}>
							{t("connect.cancel")}
						</Button>
					</div>
				) : (
					<div className="flex flex-wrap gap-2">
						<Button
							variant="outline"
							disabled={
								!connected || !paper.path || busy || libraryState.restoring
							}
							onClick={() => download(false)}
						>
							<Download />
							{t(pin ? "shelf.redownload" : "shelf.download")}
						</Button>
						{assets.pdfUrl && (
							<Button
								variant="outline"
								disabled={busy || libraryState.restoring || !connected}
								onClick={() => download(true)}
							>
								{t("shelf.fromSite")}
							</Button>
						)}
						{pin && (
							<Button variant="ghost" disabled={busy} onClick={remove}>
								{t("shelf.remove")}
							</Button>
						)}
					</div>
				)}
				<div className="flex flex-wrap gap-2">
					<Button
						variant="secondary"
						disabled={!editable}
						onClick={() => edit({ isRead: !paper.is_read })}
					>
						{t(paper.is_read ? "shelf.markUnread" : "shelf.markRead")}
					</Button>
					{undo && (
						<Button
							variant="ghost"
							disabled={!editable}
							onClick={() => edit(undo, true)}
						>
							<Undo2 />
							{t("shelf.undo")}
						</Button>
					)}
				</div>
				<div className="flex flex-wrap gap-2">
					{visiblePaperTags(paper.tags).map((item) => (
						<button
							className="inline-flex max-w-full items-center gap-1 break-all rounded-md bg-muted px-2 py-2"
							style={tagChipStyle(item.color)}
							type="button"
							key={item.name}
							disabled={!editable || !isEditablePaperTag(item)}
							aria-label={
								isEditablePaperTag(item)
									? t("shelf.removeTag", { tag: item.name })
									: item.name
							}
							onClick={() =>
								edit({
									tags: paper.tags.filter(
										(raw) =>
											tagName(raw).toLowerCase() !== item.name.toLowerCase(),
									),
								})
							}
						>
							{item.name}
							{isEditablePaperTag(item) && (
								<Minus className="size-3 shrink-0" />
							)}
						</button>
					))}
				</div>
				<form
					className="flex min-w-0 gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						const value = tag.trim();
						if (!editable || !value) return;
						if (
							!isEditablePaperTag(value) ||
							paper.tags.some(
								(item) => tagName(item).toLowerCase() === value.toLowerCase(),
							)
						) {
							setError(t("shelf.invalidTag"));
							return;
						}
						void edit({ tags: [...paper.tags, value] });
					}}
				>
					<Input
						disabled={!editable}
						className="min-w-0 text-base"
						value={tag}
						onChange={(e) => setTag(e.target.value)}
						maxLength={100}
						aria-label={t("shelf.newTag")}
						placeholder={t("shelf.newTag")}
					/>
					<Button
						type="submit"
						variant="outline"
						disabled={!editable || !tag.trim()}
						aria-label={t("shelf.newTag")}
					>
						<Plus />
					</Button>
				</form>
				{paper.doi && (
					<button
						type="button"
						className="flex items-center gap-2 break-all text-left"
						onClick={() => copy(paper.doi ?? "")}
					>
						<Copy className="size-4 shrink-0" />
						DOI · {paper.doi}
					</button>
				)}
				{source && (
					<button
						type="button"
						className="flex items-center gap-2 break-all text-left text-muted-foreground"
						onClick={() => copy(source)}
					>
						<Copy className="size-4 shrink-0" />
						{source}
					</button>
				)}
				{paper.abstract && (
					<p className="select-text whitespace-pre-wrap text-base leading-relaxed">
						{paper.abstract}
					</p>
				)}
			</DialogContent>
		</Dialog>
	);
}
