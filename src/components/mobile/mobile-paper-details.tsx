import { BookOpen, Copy, Download, Minus, Plus, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { bridgeRpc } from "@/lib/bridge/client";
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
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { tagChipStyle } from "@/lib/ui/tag-colors";
import type { LibraryState } from "./hooks/use-mobile-papers";
import { MobileSheet } from "./mobile-sheet";
import {
	type PinnedPaper,
	readPin,
	removePin,
	savePin,
} from "./offline-library";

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
	onOpen?: (paper: PaperMetadata) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("mobile");
	const [paper, setPaper] = useState(initial);
	const [undo, setUndo] = useState<Change | null>(null);
	const [tag, setTag] = useState("");
	const [busy, setBusy] = useState(false);
	const { downloads, details } = libraryState;
	const progress = downloads.progress.get(paper.id);
	const [confirmRemove, setConfirmRemove] = useState(false);
	const [removed, setRemoved] =
		useState<Awaited<ReturnType<typeof readPin>>>(null);
	const [invalidTag, setInvalidTag] = useState(false);
	const task = useRef<AbortController | null>(null);
	useEffect(() => () => task.current?.abort(), []);
	const assets = paperRemoteAssetsFromMetadata(paper);
	const source =
		assets.htmlUrl ?? resolveRemoteUrl(paper.source_url) ?? assets.pdfUrl;
	const version = details?.source?.source ? details.source : pin;
	const links = [
		{ label: "DOI", value: paper.doi },
		{ label: "", value: source },
		{
			label:
				version?.source === "remote"
					? t("readerExtra.publisher")
					: t("readerExtra.desktopPdf"),
			value: details?.source?.remoteUrl ?? version?.pdfPath,
		},
		{ label: "SHA-256", value: version?.sha256 },
	];
	const tags = visiblePaperTags(paper.tags);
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
		setInvalidTag(false);
		try {
			await action(controller.signal);
		} catch (e) {
			if (!controller.signal.aborted) {
				const conflict =
					e instanceof Error && e.message.includes("paper_conflict");
				if (conflict) void libraryState.refresh();
				notifyError(conflict ? t("shelf.conflict") : fallback);
			}
		} finally {
			setBusy(false);
			task.current = null;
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
	const remove = () =>
		run(async (signal) => {
			const original = await readPin(scope, paper.id);
			signal.throwIfAborted();
			await removePin(scope, paper.id);
			libraryState.onPin(paper.id);
			setRemoved(original);
			setConfirmRemove(false);
		}, t("shelf.removeFailed"));
	const restore = () =>
		run(async (signal) => {
			if (!removed) return;
			await savePin(
				scope,
				removed.pin,
				await removed.blob.arrayBuffer(),
				signal,
			);
			libraryState.onPin(paper.id, removed.pin);
			setRemoved(null);
		}, t("shelf.downloadFailed"));
	const editable = canWrite && connected && !!paper.path && !busy;
	const downloadDisabled = !connected || busy || libraryState.restoring;
	return (
		<MobileSheet
			open
			title={t("readerExtra.paperDetails")}
			onOpenChange={(value) => {
				if (!value) onClose();
			}}
			className="break-words [overflow-wrap:anywhere]"
		>
			<div className="min-w-0 space-y-2 select-text">
				<h2 className="font-semibold text-xl leading-tight tracking-tight">
					<PaperTitle text={paper.title} />
				</h2>
				<p className="text-muted-foreground text-sm leading-relaxed">
					{[paper.authors.join(", "), paper.publication, paper.year]
						.filter(Boolean)
						.join(" · ")}
				</p>
			</div>
			{onOpen && (
				<Button
					disabled={busy}
					onClick={() => onOpen(paper)}
					className="min-h-11"
				>
					<BookOpen />
					{t("shelf.open")}
				</Button>
			)}
			<div className="space-y-2">
				{pin && (
					<p role="status" className="text-muted-foreground text-sm">
						{t(
							pin.source === "bridge"
								? "shelf.desktopCopy"
								: "shelf.externalCopy",
						)}
						{" · "}
						{formatSize(pin.size)} ·{" "}
						{new Date(pin.pinnedAt).toLocaleDateString()}
					</p>
				)}
				{progress !== undefined ? (
					<div className="flex items-center gap-2">
						<progress
							aria-label={t("reader.pdfLoading.remote")}
							className="min-w-0 flex-1"
							max="100"
							value={progress || undefined}
						/>
						<Button
							variant="ghost"
							className="min-h-11"
							onClick={() => downloads.cancel(paper.id)}
						>
							{t("connect.cancel")}
						</Button>
					</div>
				) : confirmRemove ? (
					<div className="space-y-2 rounded-xl bg-muted p-3">
						<p>{t("libraryDesign.removeDownload")}</p>
						<div className="flex flex-wrap justify-end gap-2">
							<Button
								variant="ghost"
								className="min-h-11"
								disabled={busy}
								onClick={() => setConfirmRemove(false)}
							>
								{t("connect.cancel")}
							</Button>
							<Button
								variant="destructive"
								className="min-h-11"
								disabled={busy}
								onClick={remove}
							>
								{t("shelf.remove")}
							</Button>
						</div>
					</div>
				) : (
					<div className="flex flex-wrap gap-2">
						<Button
							variant="secondary"
							className="h-auto min-h-11 max-w-full whitespace-normal"
							disabled={downloadDisabled || !paper.path}
							onClick={() => {
								setRemoved(null);
								void downloads.start(paper);
							}}
						>
							<Download />
							{t(pin ? "shelf.redownload" : "shelf.download")}
						</Button>
						{assets.pdfUrl && (
							<Button
								variant="secondary"
								className="h-auto min-h-11 max-w-full whitespace-normal"
								disabled={downloadDisabled}
								onClick={() => {
									setRemoved(null);
									void downloads.start(paper, assets.pdfUrl ?? undefined);
								}}
							>
								{t("shelf.fromSite")}
							</Button>
						)}
						{pin && (
							<Button
								variant="ghost"
								className="min-h-11"
								disabled={busy}
								onClick={() => setConfirmRemove(true)}
							>
								{t("shelf.remove")}
							</Button>
						)}
						{removed && !pin && (
							<Button
								variant="ghost"
								className="min-h-11"
								disabled={busy}
								onClick={restore}
							>
								<Undo2 />
								{t("shelf.undo")}
							</Button>
						)}
					</div>
				)}
			</div>
			{paper.abstract && (
				<p className="select-text whitespace-pre-wrap text-base leading-relaxed">
					{paper.abstract}
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<Button
					variant="secondary"
					className="min-h-11"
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
			<details className="space-y-2">
				<summary className="min-h-11 cursor-pointer py-3 font-medium">
					{t("library.tag")} ·{" "}
					{tags.map((tag) => tag.name).join(" · ") || t("shelf.newTag")}
				</summary>
				<div className="flex flex-wrap gap-2">
					{tags.map((item) => (
						<button
							className="inline-flex min-h-11 max-w-full items-center gap-1 break-all rounded-md bg-muted px-2 py-2"
							style={tagChipStyle(item.color)}
							type="button"
							key={item.name}
							disabled={!editable || !isEditablePaperTag(item)}
							aria-label={
								editable && isEditablePaperTag(item)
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
							{editable && isEditablePaperTag(item) && (
								<Minus className="size-3 shrink-0" />
							)}
						</button>
					))}
				</div>
				{canWrite && connected && (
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
								setInvalidTag(true);
								return;
							}
							void edit({ tags: [...paper.tags, value] });
						}}
					>
						<Input
							disabled={!editable}
							className="h-11 min-w-0 text-base"
							value={tag}
							aria-invalid={invalidTag}
							onChange={(e) => {
								setInvalidTag(false);
								setTag(e.target.value);
							}}
							maxLength={100}
							aria-label={t("shelf.newTag")}
							placeholder={t("shelf.newTag")}
						/>
						<Button
							className="size-11"
							type="submit"
							variant="outline"
							disabled={!editable || !tag.trim()}
							aria-label={t("shelf.newTag")}
						>
							<Plus />
						</Button>
					</form>
				)}

				{invalidTag && (
					<p role="alert" className="text-destructive">
						{t("shelf.invalidTag")}
					</p>
				)}
			</details>
			{links.some((link) => link.value) && (
				<details className="space-y-1">
					<summary className="min-h-11 cursor-pointer py-3 font-medium">
						{t("libraryDesign.sourceDetails")}
					</summary>
					{links.map(
						({ label, value }) =>
							value && (
								<button
									key={label}
									type="button"
									className="flex min-h-11 items-center gap-2 break-all text-left text-muted-foreground"
									onClick={() => void copy(value)}
								>
									<Copy className="size-4 shrink-0" />
									{label && `${label} · `}
									{value}
								</button>
							),
					)}
				</details>
			)}
		</MobileSheet>
	);
}

export function formatSize(bytes: number) {
	return bytes < 1048576
		? `${Math.ceil(bytes / 1024)} KiB`
		: `${(bytes / 1048576).toFixed(1)} MiB`;
}
