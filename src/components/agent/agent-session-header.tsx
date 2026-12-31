import {
	Archive,
	ArchiveRestore,
	ArrowLeft,
	CheckSquare,
	Copy,
	Ellipsis,
	FilePlus2,
	GitFork,
	PanelRight,
	Pencil,
	Pin,
	PinOff,
	Trash2,
} from "lucide-react";
import { memo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import { ChatAction } from "@/components/agent/bottom-chat";
import {
	SessionDeleteDialog,
	SessionRenameDialog,
} from "@/components/agent/session-dialogs";
import { SessionSubagentsPopover } from "@/components/agent/subagent-card";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	useActiveChatLines,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import { useSessionMetaStore } from "@/hooks/use-app-stores";
import type { AcpDeleteSessionResult, AgentTemplate } from "@/lib/agent/api";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import {
	lookupSessionMeta,
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { copyTextToClipboard } from "@/lib/platform/clipboard";

type AgentSessionHeaderProps = {
	agentId: string | null;
	agentName: string;
	agentTemplate: AgentTemplate | null;
	sessionId: string;
	compact: boolean;
	onRename: (nextTitle: string) => void;
	onFork: () => void;
	onCopyMarkdown: () => void;
	onSaveToNote: () => void;
	onEnterSelectMode: () => void;
	onArchive: () => void;
	onUnarchive: () => void;
	onDelete: () => Promise<AcpDeleteSessionResult | undefined>;
	onOpenChildSession: (childSessionId: string, label: string) => void;
	onReturnToParent: (parentSessionId: string) => void;
	workStatusHidden: boolean;
	onToggleWorkStatus?: () => void;
	/** Preferred side for the session actions dropdown menu. */
	menuSide?: "top" | "right" | "bottom" | "left";
};

/** Subscribes independently so streaming updates do not invalidate the composer. */
export const AgentSessionHeader = memo(function AgentSessionHeader({
	agentId,
	agentName,
	agentTemplate,
	sessionId,
	compact,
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
	workStatusHidden,
	onToggleWorkStatus,
	menuSide = "bottom",
}: AgentSessionHeaderProps) {
	const { t } = useTranslation("agent");
	const lines = useActiveChatLines();
	const title = useAgentSessionStore(
		(s) => s.sessions.find((item) => item.id === sessionId)?.title ?? "",
	);
	const durableId = useAgentSessionStore(
		(s) =>
			s.sessions
				.find((item) => item.id === sessionId)
				?.providerSessionId?.trim() || sessionId,
	);
	const metaKey = sessionMetaKey(agentId, durableId);
	const meta = useSessionMetaStore((s) =>
		lookupSessionMeta(s.entries, agentId, durableId),
	);
	const [dialog, setDialog] = useState<"rename" | "delete" | null>(null);
	const menu = useRef<HTMLButtonElement>(null);
	const returnFocus = useRef<HTMLElement | null>(null);
	const displayTitle = displayHistoryTitle(title, "") || t("zen.untitled");
	const parent = meta?.parentSessionId;
	const hasTranscript = lines.length > 0;
	const actions = (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<QuietIconButton ref={menu} aria-label={t("sessionMenu.more")}>
						<Ellipsis className="size-4" />
					</QuietIconButton>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					side={menuSide}
					align={menuSide === "left" || menuSide === "right" ? "start" : "end"}
					sideOffset={menuSide === "left" || menuSide === "right" ? 8 : 4}
					collisionPadding={8}
					className="w-52"
					onCloseAutoFocus={(event) => {
						if (dialog) event.preventDefault();
					}}
				>
					{compact && (
						<DropdownMenuLabel
							className="truncate text-xs text-muted-foreground"
							title={displayTitle}
						>
							{displayTitle}
						</DropdownMenuLabel>
					)}
					{compact && parent && (
						<DropdownMenuItem onSelect={() => onReturnToParent(parent)}>
							<ArrowLeft />
							{t("subagents.returnParent")}
						</DropdownMenuItem>
					)}
					<DropdownMenuItem
						onSelect={() => {
							returnFocus.current = menu.current;
							setDialog("rename");
						}}
					>
						<Pencil />
						{t("history.rename")}
					</DropdownMenuItem>
					{!meta?.archivedAt && metaKey && (
						<DropdownMenuItem
							onSelect={() => sessionMetaStore.getState().togglePin(metaKey)}
						>
							{meta?.pinned ? <PinOff /> : <Pin />}
							{meta?.pinned ? t("sessionMenu.unpin") : t("sessionMenu.pin")}
						</DropdownMenuItem>
					)}
					{hasTranscript && (
						<>
							<DropdownMenuSeparator />
							{compact && (
								<DropdownMenuItem onSelect={onFork}>
									<GitFork />
									{t("fork.action")}
								</DropdownMenuItem>
							)}
							<DropdownMenuItem onSelect={onSaveToNote}>
								<FilePlus2 />
								{t("saveNote.action")}
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={() => onEnterSelectMode()}>
								<CheckSquare />
								{t("selection.selectMessages")}
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={onCopyMarkdown}>
								<Copy />
								{t("sessionMenu.copyMarkdown")}
							</DropdownMenuItem>
						</>
					)}
					<DropdownMenuItem
						onSelect={() =>
							void copyTextToClipboard(durableId, {
								successMessage: t("copied"),
								errorMessage: t("copyFailed"),
							})
						}
					>
						<Copy />
						{t("sessionMenu.copyId")}
					</DropdownMenuItem>
					<DropdownMenuSeparator />
					{meta?.archivedAt ? (
						<DropdownMenuItem onSelect={onUnarchive}>
							<ArchiveRestore />
							{t("archive.restore")}
						</DropdownMenuItem>
					) : (
						<DropdownMenuItem onSelect={onArchive}>
							<Archive />
							{t("archive.action")}
						</DropdownMenuItem>
					)}
					<DropdownMenuItem
						variant="destructive"
						onSelect={() => {
							returnFocus.current = menu.current;
							setDialog("delete");
						}}
					>
						<Trash2 />
						{t("history.delete")}
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			{dialog === "rename" && (
				<SessionRenameDialog
					title={displayTitle}
					onRename={onRename}
					returnFocus={returnFocus.current}
					onClose={() => setDialog(null)}
				/>
			)}
			{dialog === "delete" && (
				<SessionDeleteDialog
					sessionId={sessionId}
					title={displayTitle}
					onDelete={onDelete}
					returnFocus={returnFocus.current}
					onClose={() => setDialog(null)}
				/>
			)}
		</>
	);
	if (compact) return actions;
	return (
		<div className="flex h-11 min-w-0 shrink-0 items-center gap-1.5 px-4 @min-[42rem]/chat:px-11">
			{parent && (
				<ChatAction
					label={t("subagents.returnParent")}
					onClick={() => onReturnToParent(parent)}
				>
					<ArrowLeft className="size-3.5" />
				</ChatAction>
			)}
			{agentTemplate && (
				<span className="shrink-0" title={agentName}>
					<AgentLogo template={agentTemplate} />
				</span>
			)}
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="min-w-0 shrink justify-start px-1.5 text-sm"
				title={displayTitle}
				aria-label={`${t("history.rename")} · ${displayTitle}`}
				onClick={(event) => {
					returnFocus.current = event.currentTarget;
					setDialog("rename");
				}}
			>
				<span className="truncate">{displayTitle}</span>
			</Button>
			{meta?.forkedFromSessionId && (
				<Badge variant="secondary" title={t("fork.forkedBadge")}>
					<GitFork />
					{t("fork.badge")}
				</Badge>
			)}
			{meta?.archivedAt ? (
				<Badge variant="secondary">
					<Archive />
					{t("archive.badge")}
				</Badge>
			) : null}
			<div className="ml-auto flex shrink-0 items-center gap-1">
				<SessionSubagentsPopover
					lines={lines}
					onOpenChildSession={onOpenChildSession}
				/>
				{hasTranscript && (
					<>
						<ChatAction label={t("fork.action")} onClick={onFork}>
							<GitFork className="size-3.5" />
						</ChatAction>
						<ChatAction label={t("saveNote.action")} onClick={onSaveToNote}>
							<FilePlus2 className="size-3.5" />
						</ChatAction>
					</>
				)}
				{onToggleWorkStatus && (
					<ChatAction
						label={
							workStatusHidden ? t("workStatus.show") : t("workStatus.hideCard")
						}
						pressed={!workStatusHidden}
						onClick={onToggleWorkStatus}
					>
						<PanelRight className="size-3.5" />
					</ChatAction>
				)}
				{actions}
			</div>
		</div>
	);
});
