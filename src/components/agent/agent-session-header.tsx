import { useSessionMetaStore } from "@/hooks/use-app-stores";
/**
 * Compact Workspace Session Header Bar for Agent tabs (and popout window).
 *
 * Apple-design craft:
 *  - Translucent floating chrome (`apple-glass-bar`) with subtle edge falloff
 *    instead of a heavy solid divider strip
 *  - Optical title typography (510 weight, tight tracking), tabular-nums stats
 *  - Clear spatial grouping: telemetry/subagents separated by hairline from actions
 *  - Instant pointer-down response (`apple-press`) on every interactive control
 */

import {
	Archive,
	ArchiveRestore,
	ArrowLeft,
	Check,
	CheckSquare,
	Copy,
	FilePlus2,
	GitFork,
	MoreHorizontal,
	PanelRight,
	PencilLine,
	Pin,
	PinOff,
	Trash2,
} from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AgentLogo } from "@/components/agent/agent-logo";
import { SessionSubagentsPopover } from "@/components/agent/subagent-card";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { AgentTemplate } from "@/lib/agent/api";
import type { ChatLine } from "@/lib/agent/chat-state";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import {
	lookupSessionMeta,
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";

export type AgentSessionHeaderProps = {
	agentId: string | null;
	agentName: string;
	agentTemplate: AgentTemplate | null;
	sessionId: string | null;
	providerSessionId?: string | null;
	title: string;
	lines: ChatLine[];
	compact?: boolean;
	onRename?: (nextTitle: string) => void;
	onFork?: () => void;
	onCopyMarkdown?: () => void;
	onSaveToNote?: () => void;
	onEnterSelectMode?: () => void;
	onArchive?: () => void;
	onUnarchive?: () => void;
	onDelete?: () => void;
	onOpenChildSession?: (childSessionId: string, label: string) => void;
	onReturnToParent?: (parentSessionId: string) => void;
	/** Whether the work-status card is currently hidden (toggle tooltip state). */
	workStatusHidden?: boolean;
	onToggleWorkStatus?: () => void;
};

export const AgentSessionHeader = memo(function AgentSessionHeader({
	agentId,
	agentName,
	agentTemplate,
	sessionId,
	providerSessionId,
	title,
	lines,
	compact = false,
	onRename,
	onFork,
	onCopyMarkdown,
	onSaveToNote,
	onEnterSelectMode,
	onArchive,
	onUnarchive,
	onDelete,
	onOpenChildSession,
	onReturnToParent,
	workStatusHidden = false,
	onToggleWorkStatus,
}: AgentSessionHeaderProps) {
	const { t } = useTranslation("agent");
	const durableId = providerSessionId?.trim() || sessionId;
	const metaKey = sessionMetaKey(agentId, durableId);

	const meta = useSessionMetaStore((s) =>
		lookupSessionMeta(s.entries, agentId, durableId),
	);
	const isPinned = Boolean(meta?.pinned);
	const isArchived = Boolean(meta?.archivedAt);
	const parentSessionId = meta?.parentSessionId ?? null;
	const forkedFrom = meta?.forkedFromSessionId ?? null;

	const displayTitle = displayHistoryTitle(title, "") || t("zen.untitled");
	const [editingTitle, setEditingTitle] = useState(false);
	const [draftTitle, setDraftTitle] = useState(displayTitle);
	const [editWidth, setEditWidth] = useState<number | null>(null);
	const [copied, setCopied] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const titleButtonRef = useRef<HTMLButtonElement>(null);

	const beginEditing = () => {
		setEditWidth(titleButtonRef.current?.getBoundingClientRect().width ?? null);
		setEditingTitle(true);
	};

	useEffect(() => {
		if (!editingTitle) setDraftTitle(displayTitle);
	}, [displayTitle, editingTitle]);

	useEffect(() => {
		if (editingTitle) {
			inputRef.current?.focus();
			inputRef.current?.select();
		}
	}, [editingTitle]);

	const commitRename = () => {
		setEditingTitle(false);
		const trimmed = draftTitle.trim();
		if (trimmed && trimmed !== displayTitle && onRename) {
			onRename(trimmed);
		}
	};

	const hasTranscript = lines.length > 0;

	const handleCopyMd = () => {
		if (!onCopyMarkdown) return;
		onCopyMarkdown();
		setCopied(true);
		setTimeout(() => setCopied(false), 1400);
	};

	const handleCopyId = () => {
		if (!durableId) return;
		void copyTextToClipboard(durableId);
		toast.success(t("copied"));
	};

	return (
		<div
			className={cn(
				"apple-glass-bar sticky top-0 z-10 flex h-11 shrink-0 items-center justify-between gap-2 px-4",
				compact && "h-9 px-2.5",
			)}
		>
			{/* Left: parent wayfinding pill + agent emblem + optical-tracked title */}
			<div className="flex min-w-0 flex-1 items-center gap-2">
				{parentSessionId && onReturnToParent ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								onClick={() => onReturnToParent(parentSessionId)}
								className="apple-press inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-foreground/[0.06] px-2 text-caption font-medium text-muted-foreground hover:bg-foreground/[0.1] hover:text-foreground"
							>
								<ArrowLeft className="size-3" />
								<span>{t("subagents.returnParent")}</span>
							</button>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="text-xs">
							{t("subagents.returnParent")}
						</TooltipContent>
					</Tooltip>
				) : null}

				{agentTemplate ? (
					<span
						title={agentName}
						className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-foreground/[0.05]"
					>
						<AgentLogo
							template={agentTemplate}
							className="size-3.5 shrink-0 opacity-90"
						/>
					</span>
				) : null}

				{editingTitle && onRename ? (
					<input
						ref={inputRef}
						value={draftTitle}
						onChange={(e) => setDraftTitle(e.target.value)}
						onBlur={commitRename}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								commitRename();
							} else if (e.key === "Escape") {
								e.preventDefault();
								setDraftTitle(displayTitle);
								setEditingTitle(false);
							}
						}}
						aria-label={t("history.renameAria")}
						style={{ width: editWidth ?? "16rem" }}
						className="h-6.5 max-w-full shrink-0 rounded-lg bg-background/90 px-2 text-sm font-medium tracking-[-0.008em] text-foreground shadow-xs outline-none ring-1 ring-brand/60"
					/>
				) : (
					<button
						ref={titleButtonRef}
						type="button"
						disabled={!onRename}
						title={onRename ? t("history.rename") : displayTitle}
						onDoubleClick={() => {
							if (onRename) beginEditing();
						}}
						onClick={() => {
							if (onRename) beginEditing();
						}}
						className={cn(
							"apple-press apple-press-soft min-w-0 truncate rounded-lg px-1.5 py-0.5 text-left text-sm font-medium tracking-[-0.008em] text-foreground/92",
							onRename && "hover:bg-foreground/[0.05]",
						)}
					>
						{displayTitle}
					</button>
				)}

				{forkedFrom ? (
					<span
						title={t("fork.forkedBadge")}
						className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.055] px-2 py-0.5 text-caption font-medium text-muted-foreground"
					>
						<GitFork className="size-2.5" />
						<span>{t("fork.badge")}</span>
					</span>
				) : null}

				{isArchived ? (
					<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/15 px-2 py-0.5 text-caption font-medium text-warning">
						<Archive className="size-2.5" />
						<span>{t("archive.badge")}</span>
					</span>
				) : null}
			</div>

			{/* Right: status indicators | hairline | session actions */}
			<div className="flex shrink-0 items-center gap-1">
				{onToggleWorkStatus ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								aria-label={
									workStatusHidden
										? t("workStatus.show")
										: t("workStatus.hideCard")
								}
								aria-pressed={!workStatusHidden}
								onClick={onToggleWorkStatus}
								className={cn(
									"apple-press flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
									!workStatusHidden && "bg-foreground/[0.06] text-foreground",
								)}
							>
								<PanelRight className="size-3.5" />
							</button>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="text-xs">
							{workStatusHidden
								? t("workStatus.show")
								: t("workStatus.hideCard")}
						</TooltipContent>
					</Tooltip>
				) : null}

				<SessionSubagentsPopover
					lines={lines}
					onOpenChildSession={onOpenChildSession}
				/>

				{hasTranscript && (onFork || onSaveToNote) ? (
					<span aria-hidden className="mx-0.5 h-3.5 w-px bg-foreground/[0.1]" />
				) : null}

				{hasTranscript && onFork ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								aria-label={t("fork.action")}
								onClick={onFork}
								className="apple-press flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
							>
								<GitFork className="size-3.5" />
							</button>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="text-xs">
							{t("fork.action")}
						</TooltipContent>
					</Tooltip>
				) : null}

				{hasTranscript && onSaveToNote ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								aria-label={t("saveNote.action")}
								onClick={onSaveToNote}
								className="apple-press flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
							>
								<FilePlus2 className="size-3.5" />
							</button>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="text-xs">
							{t("saveNote.action")}
						</TooltipContent>
					</Tooltip>
				) : null}

				{isArchived && onUnarchive ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								aria-label={t("archive.restore")}
								onClick={onUnarchive}
								className="apple-press flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground"
							>
								<ArchiveRestore className="size-3.5" />
							</button>
						</TooltipTrigger>
						<TooltipContent side="bottom" className="text-xs">
							{t("archive.restore")}
						</TooltipContent>
					</Tooltip>
				) : null}

				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							aria-label={t("sessionMenu.more")}
							className="apple-press flex size-7 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-foreground/[0.08] data-[state=open]:text-foreground"
						>
							<MoreHorizontal className="size-4" />
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						className="apple-glass-popover w-48 rounded-xl border-foreground/[0.08] p-1"
					>
						{metaKey ? (
							<DropdownMenuItem
								className="rounded-lg"
								onSelect={() => sessionMetaStore.getState().togglePin(metaKey)}
							>
								{isPinned ? (
									<PinOff className="mr-2 size-3.5" />
								) : (
									<Pin className="mr-2 size-3.5" />
								)}
								<span>
									{isPinned ? t("sessionMenu.unpin") : t("sessionMenu.pin")}
								</span>
							</DropdownMenuItem>
						) : null}
						{onRename ? (
							<DropdownMenuItem className="rounded-lg" onSelect={beginEditing}>
								<PencilLine className="mr-2 size-3.5" />
								<span>{t("history.rename")}</span>
							</DropdownMenuItem>
						) : null}
						{hasTranscript && onCopyMarkdown ? (
							<DropdownMenuItem className="rounded-lg" onSelect={handleCopyMd}>
								{copied ? (
									<Check className="mr-2 size-3.5 text-success" />
								) : (
									<Copy className="mr-2 size-3.5" />
								)}
								<span>{t("sessionMenu.copyMarkdown")}</span>
							</DropdownMenuItem>
						) : null}
						{hasTranscript && onEnterSelectMode ? (
							<DropdownMenuItem
								className="rounded-lg"
								onSelect={onEnterSelectMode}
							>
								<CheckSquare className="mr-2 size-3.5" />
								<span>{t("selection.selectMessages")}</span>
							</DropdownMenuItem>
						) : null}
						{hasTranscript && onSaveToNote ? (
							<DropdownMenuItem className="rounded-lg" onSelect={onSaveToNote}>
								<FilePlus2 className="mr-2 size-3.5" />
								<span>{t("saveNote.action")}</span>
							</DropdownMenuItem>
						) : null}
						{durableId ? (
							<DropdownMenuItem className="rounded-lg" onSelect={handleCopyId}>
								<Copy className="mr-2 size-3.5 opacity-70" />
								<span>{t("sessionMenu.copyId")}</span>
							</DropdownMenuItem>
						) : null}
						{(onArchive || onUnarchive || onDelete) && (
							<DropdownMenuSeparator className="my-1 bg-foreground/[0.08]" />
						)}
						{!isArchived && onArchive ? (
							<DropdownMenuItem className="rounded-lg" onSelect={onArchive}>
								<Archive className="mr-2 size-3.5" />
								<span>{t("archive.action")}</span>
							</DropdownMenuItem>
						) : null}
						{isArchived && onUnarchive ? (
							<DropdownMenuItem className="rounded-lg" onSelect={onUnarchive}>
								<ArchiveRestore className="mr-2 size-3.5" />
								<span>{t("archive.restore")}</span>
							</DropdownMenuItem>
						) : null}
						{onDelete ? (
							<DropdownMenuItem
								onSelect={onDelete}
								className="rounded-lg text-destructive focus:text-destructive"
							>
								<Trash2 className="mr-2 size-3.5" />
								<span>{t("history.delete")}</span>
							</DropdownMenuItem>
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
		</div>
	);
});
