/** Session history for the Agent workspace, grouped by Vault, Agent, or date.
 * Live slots and listed history share the same search, archive and row actions.
 */

import type { TFunction } from "i18next";
import {
	Archive,
	ArchiveRestore,
	ArrowLeft,
	ArrowUpDown,
	Bot,
	Clock,
	Ellipsis,
	Folder,
	FolderOpen,
	GitFork,
	ListOrdered,
	Pencil,
	Pin,
	PinOff,
	Plus,
	SlidersHorizontal,
	SquarePen,
	Trash2,
	X,
} from "lucide-react";
import {
	type CSSProperties,
	type DragEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
	type HistoryFilter,
	HistoryMarker,
	HistorySearch,
	navigateHistoryRows,
	type SessionActivity,
	sessionActivity,
} from "@/components/agent/agent-history";
import { AgentLogo } from "@/components/agent/agent-logo";
import { deleteHistorySession } from "@/components/agent/hooks/use-agent-history";
import { SessionDeleteDialog } from "@/components/agent/session-dialogs";
import { AgentRailSurfaces } from "@/components/agent/zen/agent-rail-surfaces";
import { useZenMultiVaultHistory } from "@/components/agent/zen/use-zen-history";
import {
	openSessionSortTime,
	useZenOpenRows,
} from "@/components/agent/zen/use-zen-open-rows";
import { ZenHarnessSection } from "@/components/agent/zen/zen-session-list";
import { FileTreeDisclosureIcon } from "@/components/sidebar/file-tree/file-tree-primitives";
import {
	FILE_TREE_ROW_STATE,
	TREE_ROW_ACTION_STATE,
	TREE_ROW_INDENT_STEP_PX,
	TREE_ROW_INSET_PX,
} from "@/components/sidebar/tree-row-styles";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { Spinner } from "@/components/ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	useSessionMetaStore,
	useVaultStore,
	useZenStore,
} from "@/hooks/use-app-stores";
import { useImeGuard } from "@/hooks/use-ime-guard";
import { agentDock } from "@/lib/agent/agent-dock-registry";
import type { AcpSessionInfo } from "@/lib/agent/api";
import { setUserHistoryTitle } from "@/lib/agent/history-title-cache";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import { invalidateHarnessHistory } from "@/lib/agent/session-history-cache";
import {
	hasPendingCompletion,
	lookupSessionMeta,
	normalizeVaultKey,
	type SessionFolder,
	type SessionGroupBy,
	type SessionSortMode,
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { sessionHistoryItem } from "@/lib/agent/session-ref";
import { zenStore } from "@/lib/agent/zen-store";
import { matchesVault, vaultPathKey } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { vaultDisplayName } from "@/lib/vault";
import { focusAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { focusOwnedAgentSession } from "@/lib/workspace/agent/open-owned-session";

type SidebarSessionRow = {
	key: string;
	metaKey: string;
	durableId: string;
	title: string;
	status: SessionActivity | null;
	queuedCount?: number;
	/** A finished reply the user has not opened yet: the row shows a green dot. */
	unviewed: boolean;
	sortAt: number;
	active: boolean;
	slotId: string | null;
	sessionId: string | null;
	agentId: string | null;
	agentName: string;
	agentTemplate: string | null;
	vaultPath: string | null;
	parentSessionId: string | null;
	pinned: boolean;
	archivedAt: number | null;
	folderId: string | null;
	forkedFrom: string | null;
	history?: AcpSessionInfo;
	children?: SidebarSessionRow[];
};

const GROUP_CONTENT =
	"space-y-0.5 overflow-hidden duration-(--motion-duration-fast) [--radix-accordion-content-height:var(--radix-collapsible-content-height)] motion-safe:data-open:animate-accordion-down motion-safe:data-closed:animate-accordion-up";

const DRAG_MIME = "application/x-agentero-session";

/**
 * Agent-section rows have no leading glyph, so nudge them from the depth-1
 * inset (22px) onto the section label column (10px inset + 16px icon slot +
 * 4px gap = 30px). This keeps the child titles aligned with their harness
 * header instead of leaving a blank icon column.
 */
const AGENT_SECTION_LABEL_NUDGE_PX = 8;

/** Manual-sort drag payload; rows only reorder inside the container they started in. */
type SessionReorder = {
	containerKey: string;
	dragRef: { current: { key: string; containerKey: string } | null };
	onDrop: (draggedKey: string, side: "before" | "after") => void;
};

/** Exact content inset shared with the FileTree sidebar (`tree-rows.tsx`). */
function sidebarTreeIndentStyle(depth: number): CSSProperties {
	return {
		paddingLeft: TREE_ROW_INSET_PX + depth * TREE_ROW_INDENT_STEP_PX,
	};
}

function formatRelativeAge(
	ts: number,
	now: number,
	t: TFunction<"agent">,
): string {
	if (!ts || !Number.isFinite(ts)) return "";
	const mins = Math.floor((now - ts) / 60_000);
	if (mins < 1) return t("sidebar.age.now");
	if (mins < 60) return t("sidebar.age.minute", { count: mins });
	const hours = Math.floor(mins / 60);
	if (hours < 24) return t("sidebar.age.hour", { count: hours });
	const days = Math.floor(hours / 24);
	if (days < 30) return t("sidebar.age.day", { count: days });
	if (days < 365)
		return t("sidebar.age.month", { count: Math.floor(days / 30) });
	return t("sidebar.age.year", { count: Math.floor(days / 365) });
}

function timeBucketKey(ts: number): "today" | "yesterday" | "week" | "earlier" {
	if (!ts) return "earlier";
	const now = new Date();
	const startOfToday = new Date(
		now.getFullYear(),
		now.getMonth(),
		now.getDate(),
	).getTime();
	if (ts >= startOfToday) return "today";
	if (ts >= startOfToday - 86_400_000) return "yesterday";
	if (ts >= startOfToday - 7 * 86_400_000) return "week";
	return "earlier";
}

const GROUP_OPTIONS: readonly {
	id: SessionGroupBy;
	icon: typeof Folder;
	labelKey:
		| "sidebar.groupByProject"
		| "sidebar.groupByTime"
		| "sidebar.groupByAgent";
}[] = [
	{ id: "project", icon: Folder, labelKey: "sidebar.groupByProject" },
	{ id: "time", icon: Clock, labelKey: "sidebar.groupByTime" },
	{ id: "agent", icon: Bot, labelKey: "sidebar.groupByAgent" },
];

const SORT_OPTIONS: readonly {
	id: SessionSortMode;
	icon: typeof Folder;
	labelKey: "sidebar.sortManual" | "sidebar.sortRecent";
}[] = [
	{ id: "manual", icon: ArrowUpDown, labelKey: "sidebar.sortManual" },
	{ id: "recent", icon: Clock, labelKey: "sidebar.sortRecent" },
];

/** Manual ranks win where present; new sessions without a rank sit on top. */
function compareSidebarRows(
	a: SidebarSessionRow,
	b: SidebarSessionRow,
	sortMode: SessionSortMode,
	manualRanks: Record<string, number>,
): number {
	if (sortMode === "manual") {
		const rankA = manualRanks[a.metaKey];
		const rankB = manualRanks[b.metaKey];
		if (rankA !== undefined || rankB !== undefined) {
			if (rankA === undefined) return -1;
			if (rankB === undefined) return 1;
			if (rankA !== rankB) return rankA - rankB;
		}
	}
	return b.sortAt - a.sortAt;
}

/** A fresh draft has only a transient slot id and no restorable history entry. */
function isDraftRow(row: SidebarSessionRow) {
	return row.slotId !== null && !row.sessionId && row.durableId === row.slotId;
}

function SessionMenuItems({
	row,
	folders,
	inMenu,
	onStartRename,
	onTogglePin,
	onMoveFolder,
	onArchive,
	onRestore,
	onDelete,
	onClose,
}: {
	row: SidebarSessionRow;
	folders: SessionFolder[];
	inMenu: "dropdown" | "context";
	onStartRename: () => void;
	onTogglePin: () => void;
	onMoveFolder: (folderId: string | null) => void;
	onArchive: () => void;
	onRestore: () => void;
	onDelete: () => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("agent");
	const Item = inMenu === "context" ? ContextMenuItem : DropdownMenuItem;
	const Label = inMenu === "context" ? ContextMenuLabel : DropdownMenuLabel;
	const Sep =
		inMenu === "context" ? ContextMenuSeparator : DropdownMenuSeparator;

	if (isDraftRow(row)) {
		return (
			<Item onSelect={onClose}>
				<X />
				{t("zen.close")}
			</Item>
		);
	}
	const matchingFolders = folders.filter(
		(f) => !f.vaultPath || matchesVault(row.vaultPath, f.vaultPath),
	);

	return (
		<>
			{!row.archivedAt ? (
				<Item onSelect={onTogglePin}>
					{row.pinned ? (
						<PinOff className="mr-2 size-3.5" />
					) : (
						<Pin className="mr-2 size-3.5" />
					)}
					<span>
						{row.pinned ? t("sessionMenu.unpin") : t("sessionMenu.pin")}
					</span>
				</Item>
			) : null}
			<Item onSelect={onStartRename}>
				<Pencil className="mr-2 size-3.5" />
				<span>{t("history.rename")}</span>
			</Item>
			{!row.archivedAt && (row.folderId || matchingFolders.length > 0) ? (
				<>
					<Sep />
					<Label className="text-xs font-medium text-muted-foreground">
						{t("sidebar.moveToFolder")}
					</Label>
					{row.folderId ? (
						<Item onSelect={() => onMoveFolder(null)}>
							<X className="mr-2 size-3.5" />
							<span>{t("sidebar.removeFromFolder")}</span>
						</Item>
					) : null}
					{matchingFolders.map((folder) => (
						<Item key={folder.id} onSelect={() => onMoveFolder(folder.id)}>
							<Folder className="mr-2 size-3.5" />
							<span className="truncate">{folder.name}</span>
						</Item>
					))}
				</>
			) : null}
			{row.slotId ? (
				<Item onSelect={onClose}>
					<X className="mr-2 size-3.5" />
					<span>{t("zen.close")}</span>
				</Item>
			) : null}
			<Sep />
			{row.archivedAt ? (
				<Item onSelect={onRestore}>
					<ArchiveRestore className="mr-2 size-3.5" />
					<span>{t("archive.restore")}</span>
				</Item>
			) : (
				<Item onSelect={onArchive}>
					<Archive className="mr-2 size-3.5" />
					<span>{t("archive.action")}</span>
				</Item>
			)}
			<Item
				onSelect={onDelete}
				className="text-destructive focus:text-destructive"
			>
				<Trash2 className="mr-2 size-3.5" />
				<span>{t("history.delete")}</span>
			</Item>
		</>
	);
}

// A menu's default restore target can steal focus from the new inline input.
function focusRenameInput(input: HTMLInputElement | null, event?: Event) {
	if (!input) return;
	event?.preventDefault();
	input.focus();
	input.select();
}

function SidebarSessionRowView({
	row,
	age,
	depth = 0,
	isSubagent = false,
	showAgentLogo,
	showVaultSubtitle = false,
	folders,
	onActivate,
	onClose,
	onRename,
	onArchive,
	onRestore,
	onDelete,
	reorder,
}: {
	row: SidebarSessionRow;
	age: string;
	depth?: number;
	isSubagent?: boolean;
	showAgentLogo: boolean;
	showVaultSubtitle?: boolean;
	folders: SessionFolder[];
	onActivate: () => void;
	onClose: () => void;
	onRename: (nextTitle: string) => void;
	onArchive: () => void;
	onRestore: () => void;
	onDelete: (trigger: HTMLElement | null) => void;
	reorder?: SessionReorder;
}) {
	const { t, i18n } = useTranslation("agent");
	const label = displayHistoryTitle(row.title, "") || t("zen.untitled");
	const menuRef = useRef<HTMLButtonElement>(null);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(label);
	const [dropSide, setDropSide] = useState<"before" | "after" | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const { isBlockedByIme, compositionProps } = useImeGuard();

	useEffect(() => {
		if (!editing) setDraft(label);
	}, [label, editing]);

	useEffect(() => {
		if (editing) focusRenameInput(inputRef.current);
	}, [editing]);

	const commitRename = () => {
		setEditing(false);
		const trimmed = draft.trim();
		if (trimmed && trimmed !== label) {
			onRename(trimmed);
		}
	};

	const draftRow = isDraftRow(row);
	const canReorder =
		!draftRow && Boolean(reorder) && !isSubagent && !row.archivedAt;
	// Opening a session clears unread replies, never outstanding approvals.
	const marker =
		row.status ?? (row.unviewed && !row.active ? "completed" : null);
	/**
	 * Vault/time groupings carry a logo per row, so every row reserves the
	 * leading slot (status dot included). Agent groupings leave it out and
	 * instead align the label with the section header's label; a running turn
	 * shows its dot after the label so the title column does not jump.
	 */
	const showLeadingSlot = isSubagent || showAgentLogo;
	const trailingStatus = Boolean(marker) && !showLeadingSlot;
	const rowIndent = sidebarTreeIndentStyle(depth);
	const rowStyle =
		showAgentLogo || isSubagent
			? rowIndent
			: {
					...rowIndent,
					paddingLeft:
						(rowIndent.paddingLeft as number) + AGENT_SECTION_LABEL_NUDGE_PX,
				};

	const acceptsReorderDrag = (event: DragEvent<HTMLDivElement>) => {
		if (!reorder || !canReorder) return false;
		const source = reorder.dragRef.current;
		return (
			source !== null &&
			source.containerKey === reorder.containerKey &&
			source.key !== row.metaKey &&
			event.dataTransfer.types.includes(DRAG_MIME)
		);
	};

	const reorderDropSide = (event: DragEvent<HTMLDivElement>) => {
		const rect = event.currentTarget.getBoundingClientRect();
		return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
	};

	const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
		if (draftRow || !row.metaKey) return;
		event.dataTransfer.setData(DRAG_MIME, row.metaKey);
		event.dataTransfer.effectAllowed = "move";
		if (reorder && canReorder) {
			reorder.dragRef.current = {
				key: row.metaKey,
				containerKey: reorder.containerKey,
			};
		}
	};

	const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
		if (!acceptsReorderDrag(event)) return;
		event.preventDefault();
		event.stopPropagation();
		event.dataTransfer.dropEffect = "move";
		setDropSide(reorderDropSide(event));
	};

	const handleDrop = (event: DragEvent<HTMLDivElement>) => {
		if (!reorder || !acceptsReorderDrag(event)) return;
		event.preventDefault();
		event.stopPropagation();
		const draggedKey =
			event.dataTransfer.getData(DRAG_MIME) || reorder.dragRef.current?.key;
		setDropSide(null);
		reorder.dragRef.current = null;
		if (draggedKey && draggedKey !== row.metaKey) {
			reorder.onDrop(draggedKey, reorderDropSide(event));
		}
	};

	const rowInner = (
		<div
			role="treeitem"
			aria-selected={row.active}
			tabIndex={-1}
			draggable={
				!draftRow && !editing && !row.archivedAt && Boolean(row.metaKey)
			}
			onDragStart={handleDragStart}
			onDragOver={handleDragOver}
			onDragLeave={() => setDropSide(null)}
			onDrop={handleDrop}
			onDragEnd={() => {
				setDropSide(null);
				if (reorder) reorder.dragRef.current = null;
			}}
			className={cn(
				"group/row relative flex w-full items-center gap-1.5 rounded-lg pr-1.5 @max-[15rem]/rail:gap-1",
				showLeadingSlot ? "h-8" : "h-7",
				row.active
					? "bg-brand/10 text-foreground dark:bg-brand/15"
					: FILE_TREE_ROW_STATE,
			)}
			style={rowStyle}
		>
			{row.active && (
				<span
					aria-hidden
					className="pointer-events-none absolute left-0 h-4 w-0.5 rounded-full bg-brand"
				/>
			)}
			{dropSide ? (
				<span
					aria-hidden
					className={cn(
						"pointer-events-none absolute inset-x-1 z-10 h-0.5 rounded-full bg-brand",
						dropSide === "before" ? "top-0" : "bottom-0",
					)}
				/>
			) : null}
			{isSubagent && depth > 0 ? (
				<span
					aria-hidden
					className="pointer-events-none absolute top-0 bottom-0 w-px bg-foreground/[0.08]"
					style={{
						left: TREE_ROW_INSET_PX + (depth - 1) * TREE_ROW_INDENT_STEP_PX + 8,
					}}
				/>
			) : null}

			{showLeadingSlot && (
				<span className="flex size-4 shrink-0 items-center justify-center">
					{marker ? (
						<HistoryMarker status={marker} />
					) : isSubagent ? (
						<Bot className="size-3.5" />
					) : (
						<AgentLogo
							template={row.agentTemplate}
							plain
							inheritColor
							className="size-4"
						/>
					)}
				</span>
			)}
			{editing ? (
				<Input
					ref={inputRef}
					{...compositionProps}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={commitRename}
					onKeyDown={(e) => {
						if (isBlockedByIme(e)) return;
						if (e.key === "Enter") {
							e.preventDefault();
							commitRename();
						} else if (e.key === "Escape") {
							e.preventDefault();
							setDraft(label);
							setEditing(false);
						}
					}}
					aria-label={t("history.renameAria")}
					className="h-6 min-w-0 flex-1 bg-background px-1.5 text-sm text-foreground"
				/>
			) : (
				<button
					type="button"
					data-history-open=""
					onKeyDown={navigateHistoryRows}
					aria-current={row.active ? "true" : undefined}
					title={
						row.vaultPath
							? `${label} — ${vaultDisplayName(row.vaultPath)}`
							: label
					}
					onClick={onActivate}
					onDoubleClick={draftRow ? undefined : () => setEditing(true)}
					className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-sm outline-none focus-visible:ring-1 focus-visible:ring-brand"
				>
					<span
						className={cn(
							"min-w-0 flex-1 truncate",
							row.active || row.status === "pending" || row.unviewed
								? "font-medium text-foreground"
								: "text-foreground/90",
						)}
					>
						{label}
					</span>
					{row.queuedCount ? (
						<Badge
							shape="chip"
							variant="secondary"
							className="shrink-0 tabular-nums"
						>
							<ListOrdered aria-hidden />
							<span className="sr-only">{t("composer.queueLabel")}</span>
							{row.queuedCount}
						</Badge>
					) : null}
					{trailingStatus && marker ? <HistoryMarker status={marker} /> : null}
					{row.forkedFrom ? (
						<GitFork className="size-2.5 shrink-0 text-muted-foreground/65" />
					) : null}
					{showVaultSubtitle && row.vaultPath ? (
						<Badge
							variant="secondary"
							className="block max-w-16 truncate px-1.5 text-xs font-normal text-muted-foreground"
						>
							{vaultDisplayName(row.vaultPath)}
						</Badge>
					) : null}
				</button>
			)}

			{/* The resting timestamp and the hover actions share one grid slot, so
			    the slot always reserves the wider of the two and the actions can
			    never sit on top of the session title. */}
			{!editing ? (
				<div className="grid shrink-0 items-center">
					{age ? (
						<time
							dateTime={new Date(row.sortAt).toISOString()}
							title={new Date(row.sortAt).toLocaleString(i18n.language)}
							className="pointer-events-none col-start-1 row-start-1 justify-self-end text-xs whitespace-nowrap tabular-nums text-muted-foreground transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0 group-has-[[data-state=open]]/row:opacity-0 pointer-coarse:hidden @max-[15rem]/rail:text-caption"
						>
							{age}
						</time>
					) : null}
					<div className="col-start-1 row-start-1 flex items-center justify-self-end opacity-0 transition-opacity duration-100 group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
						{!draftRow && (
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								aria-label={
									row.archivedAt ? t("archive.restore") : t("archive.action")
								}
								onClick={row.archivedAt ? onRestore : onArchive}
								className={cn(
									TREE_ROW_ACTION_STATE,
									!row.archivedAt && "hidden @[284px]/rail:inline-flex",
								)}
							>
								{row.archivedAt ? <ArchiveRestore /> : <Archive />}
							</Button>
						)}
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									type="button"
									size="icon-xs"
									variant="ghost"
									ref={menuRef}
									aria-label={t("sessionMenu.more")}
									className={TREE_ROW_ACTION_STATE}
								>
									<Ellipsis className="size-3.5" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="end"
								onCloseAutoFocus={(e) => focusRenameInput(inputRef.current, e)}
								className="apple-glass-popover w-44 rounded-xl border-foreground/[0.08] p-1"
							>
								<SessionMenuItems
									row={row}
									folders={folders}
									inMenu="dropdown"
									onStartRename={() => setEditing(true)}
									onTogglePin={() =>
										sessionMetaStore.getState().togglePin(row.metaKey)
									}
									onMoveFolder={(folderId) =>
										sessionMetaStore
											.getState()
											.moveToFolder(row.metaKey, folderId)
									}
									onArchive={onArchive}
									onRestore={onRestore}
									onDelete={() => onDelete(menuRef.current)}
									onClose={onClose}
								/>
							</DropdownMenuContent>
						</DropdownMenu>
					</div>
				</div>
			) : null}
		</div>
	);

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{rowInner}</ContextMenuTrigger>
			<ContextMenuContent
				onCloseAutoFocus={(e) => focusRenameInput(inputRef.current, e)}
				className="apple-glass-popover w-44 rounded-xl border-foreground/[0.08] p-1"
			>
				<SessionMenuItems
					row={row}
					folders={folders}
					inMenu="context"
					onStartRename={() => setEditing(true)}
					onTogglePin={() => sessionMetaStore.getState().togglePin(row.metaKey)}
					onMoveFolder={(folderId) =>
						sessionMetaStore.getState().moveToFolder(row.metaKey, folderId)
					}
					onArchive={onArchive}
					onRestore={onRestore}
					onDelete={() => onDelete(menuRef.current)}
					onClose={onClose}
				/>
			</ContextMenuContent>
		</ContextMenu>
	);
}

function FolderGroupView({
	folder,
	depth = 1,
	rows,
	renderRow,
}: {
	folder: SessionFolder;
	depth?: number;
	rows: SidebarSessionRow[];
	renderRow: (row: SidebarSessionRow, depth: number) => React.ReactNode;
}) {
	const { t } = useTranslation("agent");
	const [dragOver, setDragOver] = useState(false);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(folder.name);
	const inputRef = useRef<HTMLInputElement>(null);
	const { isBlockedByIme, compositionProps } = useImeGuard();

	useEffect(() => {
		if (!editing) setDraft(folder.name);
	}, [folder.name, editing]);

	useEffect(() => {
		if (editing) focusRenameInput(inputRef.current);
	}, [editing]);

	const commitRename = () => {
		setEditing(false);
		const trimmed = draft.trim();
		if (trimmed && trimmed !== folder.name) {
			sessionMetaStore.getState().renameFolder(folder.id, trimmed);
		}
	};

	return (
		<Collapsible
			open={!folder.collapsed}
			onOpenChange={() =>
				sessionMetaStore.getState().toggleFolderCollapsed(folder.id)
			}
			role="treeitem"
			aria-expanded={!folder.collapsed}
			aria-selected={false}
			tabIndex={-1}
			onDragOver={(e) => {
				if (e.dataTransfer.types.includes(DRAG_MIME)) {
					e.preventDefault();
					e.dataTransfer.dropEffect = "move";
					setDragOver(true);
				}
			}}
			onDragLeave={() => setDragOver(false)}
			onDrop={(e) => {
				e.preventDefault();
				setDragOver(false);
				const key = e.dataTransfer.getData(DRAG_MIME);
				if (key) {
					sessionMetaStore.getState().moveToFolder(key, folder.id);
				}
			}}
			className={cn(
				"rounded-md transition-colors duration-150",
				dragOver && "bg-brand/10 ring-1 ring-inset ring-brand/40",
			)}
		>
			<div
				className={cn(
					"group flex h-7 w-full items-center gap-1 rounded-md pr-1",
					FILE_TREE_ROW_STATE,
				)}
				style={sidebarTreeIndentStyle(depth)}
			>
				{editing ? (
					<Input
						ref={inputRef}
						{...compositionProps}
						value={draft}
						aria-label={t("history.rename")}
						onChange={(e) => setDraft(e.target.value)}
						onBlur={commitRename}
						onKeyDown={(e) => {
							if (isBlockedByIme(e)) return;
							if (e.key === "Enter") {
								e.preventDefault();
								commitRename();
							} else if (e.key === "Escape") {
								e.preventDefault();
								setDraft(folder.name);
								setEditing(false);
							}
						}}
						className="h-6 min-w-0 flex-1 bg-background px-1.5 text-sm text-foreground"
					/>
				) : (
					<CollapsibleTrigger className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-brand">
						<FileTreeDisclosureIcon
							isExpanded={!folder.collapsed}
							icon={
								folder.collapsed ? (
									<Folder className="size-4" />
								) : (
									<FolderOpen className="size-4" />
								)
							}
						/>
						<span className="min-w-0 flex-1 truncate font-medium">
							{folder.name}
						</span>
					</CollapsibleTrigger>
				)}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="icon-xs"
							type="button"
							aria-label={t("sessionMenu.more")}
							className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-background/80 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
						>
							<Ellipsis className="size-3" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						onCloseAutoFocus={(e) => focusRenameInput(inputRef.current, e)}
						className="apple-glass-popover w-36 rounded-xl border-foreground/[0.08] p-1"
					>
						<DropdownMenuItem
							className="rounded-lg"
							onSelect={() => setEditing(true)}
						>
							<Pencil className="mr-2 size-3.5" />
							<span>{t("history.rename")}</span>
						</DropdownMenuItem>
						<DropdownMenuItem
							onSelect={() =>
								sessionMetaStore.getState().deleteFolder(folder.id)
							}
							className="rounded-lg text-destructive focus:text-destructive"
						>
							<Trash2 className="mr-2 size-3.5" />
							<span>{t("history.delete")}</span>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			<CollapsibleContent className={GROUP_CONTENT} inert={folder.collapsed}>
				{rows.map((row) => renderRow(row, depth + 1))}
			</CollapsibleContent>
		</Collapsible>
	);
}

export function AgentHistorySidebar({ active }: { active: boolean }) {
	const { t } = useTranslation("agent");
	const slots = useZenStore((s) => s.slots);
	const activeSlotId = useZenStore((s) => s.activeSlotId);
	const currentVaultPath = useVaultStore((s) => s.vaultPath);
	const recentVaults = useVaultStore((s) => s.recentVaults);

	const metaEntries = useSessionMetaStore((s) => s.entries);
	const folders = useSessionMetaStore((s) => s.folders);
	const groupBy = useSessionMetaStore((s) => s.groupBy);
	const sortMode = useSessionMetaStore((s) => s.sortMode);
	const manualRanks = useSessionMetaStore((s) => s.manualRanks);
	const collapsedGroups = useSessionMetaStore((s) => s.collapsedGroups);

	const [searchQuery, setSearchQuery] = useState("");
	const [filter, setFilter] = useState<HistoryFilter>("all");
	const [deleteTarget, setDeleteTarget] = useState<{
		row: SidebarSessionRow;
		trigger: HTMLElement | null;
	} | null>(null);
	const [archiveViewOpen, setArchiveViewOpen] = useState(false);
	// Use one clock for all rows so an idle sidebar never stays on “now”.
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!active) return;
		const tick = () => setNow(Date.now());
		tick();
		const timer = window.setInterval(tick, 60_000);
		return () => window.clearInterval(timer);
	}, [active]);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const reorderDragRef = useRef<{
		key: string;
		containerKey: string;
	} | null>(null);

	// Deduplicated cross-vault project list (active Vault first, followed by recent Vaults).
	const vaultList = useMemo(() => {
		const seen = new Set<string>();
		const out: string[] = [];
		for (const candidate of [currentVaultPath, ...recentVaults]) {
			if (!candidate) continue;
			const key = vaultPathKey(candidate);
			if (!key || seen.has(key)) continue;
			seen.add(key);
			out.push(candidate);
		}
		return out;
	}, [currentVaultPath, recentVaults]);

	const {
		agents,
		sections: multiSections,
		refresh: refreshHistory,
	} = useZenMultiVaultHistory(vaultList, active);
	const openRows = useZenOpenRows(slots);

	// Leave find-in-document alone while another panel has focus.
	useEffect(() => {
		const input = searchInputRef.current;
		const owner = input?.ownerDocument.defaultView;
		if (!active || !input || !owner) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (
				(e.metaKey || e.ctrlKey) &&
				!e.altKey &&
				!e.shiftKey &&
				!e.isComposing &&
				e.key.toLowerCase() === "f" &&
				input
					.closest("[data-agent-sidebar]")
					?.contains(input.ownerDocument.activeElement)
			) {
				e.preventDefault();
				input.focus();
				input.select();
			}
		};
		owner.addEventListener("keydown", onKeyDown);
		return () => owner.removeEventListener("keydown", onKeyDown);
	}, [active]);

	// Build unified flat row list (open tabs + multi-vault ACP history).
	const {
		activeRows,
		activeFlat,
		archivedRows,
		loadingByVault,
		loadingByAgent,
	} = useMemo(() => {
		const slotById = new Map(slots.map((slot) => [slot.id, slot]));
		const agentById = new Map(agents.map((a) => [a.id, a]));
		const loadingVaults = new Set<string>();
		const loadingAgents = new Set<string>();
		for (const sec of multiSections) {
			if (sec.loading) {
				loadingVaults.add(normalizeVaultKey(sec.vaultPath));
				loadingAgents.add(sec.agent.id);
			}
		}

		const all: SidebarSessionRow[] = [];
		const openIds = new Set<string>();
		for (const row of openRows) {
			const slot = slotById.get(row.slotId);
			const agentId = row.agentId ?? slot?.agent.id ?? null;
			const agent = agentId ? agentById.get(agentId) : undefined;
			const durableId =
				row.providerSessionId?.trim() ||
				row.pendingId ||
				row.sessionId ||
				row.slotId;
			const metaKey = sessionMetaKey(agentId, durableId);
			const meta = lookupSessionMeta(metaEntries, agentId, durableId);
			const rowVault =
				slot?.vaultPath ?? meta?.vaultPath ?? currentVaultPath ?? null;

			for (const id of [row.sessionId, row.providerSessionId, row.pendingId]) {
				if (id) openIds.add(sessionMetaKey(agentId, id));
			}

			all.push({
				key: `open:${row.slotId}:${row.sessionId ?? "draft"}`,
				metaKey,
				durableId,
				title: row.title,
				queuedCount: row.queuedCount,
				status: sessionActivity(row.status, row.needsApproval, row.queueFailed),
				unviewed: hasPendingCompletion(meta),
				sortAt: openSessionSortTime(row, multiSections),
				active: row.slotId === activeSlotId && row.activeTab,
				slotId: row.slotId,
				sessionId: row.sessionId,
				agentId,
				agentName: slot?.agent.name ?? agent?.name ?? t("defaultName"),
				agentTemplate: slot?.agent.template ?? agent?.template ?? null,
				vaultPath: rowVault,
				parentSessionId: meta?.parentSessionId ?? null,
				pinned: Boolean(meta?.pinned),
				archivedAt: meta?.archivedAt ?? null,
				folderId: meta?.folderId ?? null,
				forkedFrom: meta?.forkedFromSessionId ?? null,
			});
		}

		const seenHistory = new Set<string>();
		for (const sec of multiSections) {
			for (const session of sec.sessions) {
				const dedupeKey = sessionMetaKey(sec.agent.id, session.sessionId);
				if (openIds.has(dedupeKey) || seenHistory.has(dedupeKey)) continue;
				seenHistory.add(dedupeKey);

				const meta = lookupSessionMeta(
					metaEntries,
					sec.agent.id,
					session.sessionId,
				);
				all.push({
					key: `history:${dedupeKey}`,
					metaKey: dedupeKey,
					durableId: session.sessionId,
					title: session.title ?? "",
					status: null,
					unviewed: hasPendingCompletion(meta),
					sortAt: Date.parse(session.updatedAt ?? "") || 0,
					active: false,
					slotId: null,
					sessionId: null,
					agentId: sec.agent.id,
					agentName: sec.agent.name,
					agentTemplate: sec.agent.template,
					vaultPath: sec.vaultPath,
					parentSessionId:
						session.parentSessionId ?? meta?.parentSessionId ?? null,
					pinned: Boolean(meta?.pinned),
					archivedAt: meta?.archivedAt ?? null,
					folderId: meta?.folderId ?? null,
					forkedFrom: meta?.forkedFromSessionId ?? null,
					history: session,
				});
			}
		}

		all.sort((a, b) => compareSidebarRows(a, b, sortMode, manualRanks));

		// Keep the sorted, deduplicated flat projection for search and counts.
		// Filtering the tree would lose deep descendants or repeat matching children.
		const activeFlat = all.filter((row) => !row.archivedAt);
		const byKey = new Map(activeFlat.map((row) => [row.metaKey, row]));
		const activeRows = activeFlat.filter((row) => {
			if (!row.parentSessionId) return true;
			const parent = byKey.get(
				sessionMetaKey(row.agentId, row.parentSessionId),
			);
			if (!parent || parent === row) return true;
			parent.children ??= [];
			parent.children.push(row);
			return false;
		});

		return {
			activeRows,
			activeFlat,
			archivedRows: all.filter((row) => row.archivedAt),
			loadingByVault: loadingVaults,
			loadingByAgent: loadingAgents,
		};
	}, [
		slots,
		agents,
		multiSections,
		openRows,
		metaEntries,
		activeSlotId,
		currentVaultPath,
		sortMode,
		manualRanks,
		t,
	]);

	/**
	 * The session on screen counts as read: opening it, switching back to its
	 * tab, or returning to a focused window clears its completion dot.
	 */
	useEffect(() => {
		if (!active) return;
		const markOnScreen = () => {
			if (typeof document !== "undefined" && !document.hasFocus()) return;
			const current = activeFlat.find((row) => row.active);
			if (!current?.metaKey || !current.unviewed) return;
			sessionMetaStore.getState().markSessionSeen(current.metaKey);
		};
		markOnScreen();
		window.addEventListener("focus", markOnScreen);
		return () => window.removeEventListener("focus", markOnScreen);
	}, [active, activeFlat]);

	const defaultAgent = agents[0] ?? null;

	const newSlotFor = (opts?: {
		agentId?: string | null;
		agentName?: string | null;
		agentTemplate?: string | null;
		vaultPath?: string | null;
	}) => {
		setSearchQuery("");
		setFilter("all");
		const targetAgentId = opts?.agentId ?? defaultAgent?.id ?? null;
		const targetAgentName = opts?.agentName ?? defaultAgent?.name ?? null;
		const targetTemplate =
			opts?.agentTemplate ?? defaultAgent?.template ?? null;
		zenStore.getState().addSlot({
			agentId: targetAgentId,
			agentName: targetAgentName,
			agentTemplate: targetTemplate ?? "custom",
			vaultPath: opts?.vaultPath ?? currentVaultPath,
		});
		focusAgentComposer();
	};

	const openRow = (row: SidebarSessionRow) => {
		if (row.metaKey) {
			sessionMetaStore.getState().markSessionSeen(row.metaKey);
		}
		if (row.slotId) {
			zenStore.getState().activateSlot(row.slotId);
			// The row may already be the active slot while a surface tab holds
			// the front, so ask the dock for the tab explicitly.
			agentDock()?.focusSlot(row.slotId);
			const slot = zenStore
				.getState()
				.slots.find((candidate) => candidate.id === row.slotId);
			if (slot && row.sessionId) {
				slot.store.getState().setActiveTabId(row.sessionId);
			}
			focusAgentComposer();
			return;
		}
		if (!row.history || !row.agentId) return;
		const title =
			displayHistoryTitle(row.history.title ?? "", "") || t("zen.untitled");
		const history = {
			id: row.history.sessionId,
			agentId: row.agentId,
			agentName: row.agentName,
			title,
			startedAt: row.history.updatedAt ?? "",
			providerSessionId: row.history.sessionId,
			vaultPath: row.vaultPath,
		};
		if (focusOwnedAgentSession(sessionHistoryItem(history))) return;
		zenStore.getState().addSlot({
			agentId: row.agentId,
			agentName: row.agentName,
			agentTemplate: row.agentTemplate,
			vaultPath: row.vaultPath,
			history,
		});
		focusAgentComposer();
	};

	const closeRow = (row: SidebarSessionRow) => {
		if (!row.slotId) return;
		if (!row.sessionId) {
			zenStore.getState().removeSlot(row.slotId);
			return;
		}
		const slot = zenStore
			.getState()
			.slots.find((candidate) => candidate.id === row.slotId);
		zenStore.getState().closeSlotSession(row.slotId, row.sessionId);
		if (slot?.agent.id) {
			invalidateHarnessHistory(slot.agent.id);
			void refreshHistory();
		}
	};

	const renameRow = (row: SidebarSessionRow, nextTitle: string) => {
		if (!row.agentId) return;
		setUserHistoryTitle(row.agentId, row.durableId, nextTitle);
		if (row.slotId && row.sessionId) {
			const slot = zenStore.getState().slots.find((s) => s.id === row.slotId);
			slot?.store
				.getState()
				.setSessions((prev) =>
					prev.map((item) =>
						item.id === row.sessionId
							? { ...item, title: nextTitle, titleLocked: true }
							: item,
					),
				);
		}
	};

	const archiveRow = (row: SidebarSessionRow) => {
		const keys = [
			row.metaKey,
			...(row.children?.map((c) => c.metaKey) ?? []),
		].filter(Boolean);
		if (!keys.length) return;
		sessionMetaStore.getState().archiveSessions(keys);
		if (row.slotId) {
			closeRow(row);
		}
		toast(t("archive.archived"), {
			action: {
				label: t("archive.undo"),
				onClick: () => sessionMetaStore.getState().unarchiveSessions(keys),
			},
		});
	};

	const restoreRow = (row: SidebarSessionRow) => {
		if (!row.metaKey) return;
		sessionMetaStore.getState().unarchiveSession(row.metaKey);
		toast.success(t("archive.restored"));
	};

	const deleteRow = async (row: SidebarSessionRow) => {
		if (!row.agentId) return;
		const slot = zenStore.getState().slots.find((s) => s.id === row.slotId);
		const session = slot?.store
			.getState()
			.sessions.find((s) => s.id === row.sessionId);
		const result = await deleteHistorySession(
			session ?? {
				agentId: row.agentId,
				id: row.durableId,
				status: "completed",
			},
			row.vaultPath,
			null,
		);
		if (row.slotId) closeRow(row);
		else {
			invalidateHarnessHistory(row.agentId);
			void refreshHistory();
		}
		return result;
	};

	const normalizedQuery = searchQuery.trim().toLowerCase();
	const { activeMatches, archiveMatches } = useMemo(() => {
		if (!normalizedQuery)
			return { activeMatches: activeFlat, archiveMatches: archivedRows };
		const matches = (row: SidebarSessionRow) =>
			[
				displayHistoryTitle(row.title, "") || t("zen.untitled"),
				row.agentName,
				row.vaultPath ? vaultDisplayName(row.vaultPath) : "",
			].some((text) => text.toLowerCase().includes(normalizedQuery));
		return {
			activeMatches: activeFlat.filter(matches),
			archiveMatches: archivedRows.filter(matches),
		};
	}, [normalizedQuery, activeFlat, archivedRows, t]);

	const flatView =
		archiveViewOpen || Boolean(normalizedQuery) || filter !== "all";
	const matchingRows = archiveViewOpen
		? []
		: filter === "all"
			? activeMatches
			: activeMatches.filter((row) => row.status === filter);
	const matchingArchive =
		archiveViewOpen || (normalizedQuery && filter === "all")
			? archiveMatches
			: [];

	const pinnedRows = useMemo(
		() => activeRows.filter((row) => row.pinned),
		[activeRows],
	);

	/** Rows only reorder next to rows rendered in the same container. */
	const sessionContainerKey = (row: SidebarSessionRow): string => {
		if (row.pinned) return "pinned";
		if (groupBy === "time") return `time:${timeBucketKey(row.sortAt)}`;
		if (groupBy === "agent") return `agent:${row.agentId ?? ""}`;
		const vaultKey = normalizeVaultKey(row.vaultPath || currentVaultPath);
		return `vault:${vaultKey}:${row.folderId ?? ""}`;
	};

	const manualReorderEnabled = sortMode === "manual" && !flatView;

	const reorderSession = (
		draggedKey: string,
		target: SidebarSessionRow,
		side: "before" | "after",
	) => {
		const containerKey = sessionContainerKey(target);
		const keys = activeRows
			.filter(
				(row) =>
					!isDraftRow(row) &&
					row.metaKey &&
					row.metaKey !== draggedKey &&
					sessionContainerKey(row) === containerKey,
			)
			.map((row) => row.metaKey);
		const targetIndex = keys.indexOf(target.metaKey);
		if (targetIndex < 0) return;
		keys.splice(
			side === "after" ? targetIndex + 1 : targetIndex,
			0,
			draggedKey,
		);
		sessionMetaStore.getState().setManualRanks(keys);
	};

	const renderRowTree = (
		row: SidebarSessionRow,
		depth = 0,
		opts?: {
			showAgentLogo?: boolean;
			showVaultSubtitle?: boolean;
			isSubagent?: boolean;
		},
	) => (
		<div key={row.key}>
			<SidebarSessionRowView
				row={row}
				age={formatRelativeAge(row.sortAt, now, t)}
				depth={depth}
				isSubagent={opts?.isSubagent ?? false}
				showAgentLogo={opts?.showAgentLogo ?? groupBy !== "agent"}
				showVaultSubtitle={opts?.showVaultSubtitle ?? false}
				folders={folders}
				onActivate={() => openRow(row)}
				onClose={() => closeRow(row)}
				onRename={(next) => renameRow(row, next)}
				onArchive={() => archiveRow(row)}
				onRestore={() => restoreRow(row)}
				onDelete={(trigger) => setDeleteTarget({ row, trigger })}
				reorder={
					manualReorderEnabled && !opts?.isSubagent && row.metaKey
						? {
								containerKey: sessionContainerKey(row),
								dragRef: reorderDragRef,
								onDrop: (draggedKey, side) =>
									reorderSession(draggedKey, row, side),
							}
						: undefined
				}
			/>
			{!flatView && row.children?.length
				? row.children.map((child) =>
						renderRowTree(child, depth + 1, { ...opts, isSubagent: true }),
					)
				: null}
		</div>
	);

	const renderMatch = (row: SidebarSessionRow) =>
		renderRowTree(row, 0, {
			showAgentLogo: true,
			showVaultSubtitle: vaultList.length > 1,
		});

	return (
		<TooltipProvider delayDuration={300}>
			{deleteTarget && (
				<SessionDeleteDialog
					sessionId={deleteTarget.row.sessionId ?? deleteTarget.row.durableId}
					store={
						slots.find((slot) => slot.id === deleteTarget.row.slotId)?.store ??
						null
					}
					title={
						displayHistoryTitle(deleteTarget.row.title, "") || t("zen.untitled")
					}
					onDelete={() => deleteRow(deleteTarget.row)}
					returnFocus={deleteTarget.trigger}
					onClose={() => setDeleteTarget(null)}
				/>
			)}
			<section
				data-agent-sidebar
				data-history-surface=""
				className="@container/rail flex h-full min-h-0 w-full min-w-0 flex-col bg-sidebar/60"
				aria-label={t("history.title")}
			>
				<div className="shrink-0 space-y-1.5 p-2">
					<div className="flex min-w-0 items-center gap-1">
						{archiveViewOpen ? (
							<>
								<Button
									variant="ghost"
									className="min-w-0 flex-1 justify-start px-2"
									onClick={() => setArchiveViewOpen(false)}
								>
									<ArrowLeft className="size-4" />
									<span className="truncate">{t("archive.title")}</span>
								</Button>
								<Badge variant="secondary" className="tabular-nums text-xs">
									{archivedRows.length}
								</Badge>
							</>
						) : (
							<>
								<Button
									variant="ghost"
									className="min-w-0 flex-1 justify-start gap-2 px-2 text-sm font-medium"
									onClick={() => newSlotFor()}
								>
									<SquarePen className="size-4" aria-hidden />
									<span className="truncate">{t("zen.newConversation")}</span>
								</Button>
								<DropdownMenu>
									<Tooltip>
										<TooltipTrigger asChild>
											<DropdownMenuTrigger asChild>
												<Button
													variant="ghost"
													size="icon-sm"
													aria-label={t("sidebar.viewOptions")}
													className="text-muted-foreground"
												>
													<SlidersHorizontal className="size-4" />
												</Button>
											</DropdownMenuTrigger>
										</TooltipTrigger>
										<TooltipContent side="bottom">
											{t("sidebar.viewOptions")}
										</TooltipContent>
									</Tooltip>
									<DropdownMenuContent
										align="end"
										className="apple-glass-popover w-52 rounded-xl border-foreground/[0.08] p-1"
									>
										<DropdownMenuLabel className="px-2 pt-1 pb-1 text-xs font-medium tracking-label text-muted-foreground/85">
											{t("sidebar.grouping")}
										</DropdownMenuLabel>
										<DropdownMenuRadioGroup
											value={groupBy}
											aria-label={t("sidebar.grouping")}
											onValueChange={(value) =>
												sessionMetaStore
													.getState()
													.setGroupBy(value as SessionGroupBy)
											}
										>
											{GROUP_OPTIONS.map((opt) => {
												const Icon = opt.icon;
												return (
													<DropdownMenuRadioItem
														key={opt.id}
														value={opt.id}
														className="gap-2 rounded-md text-xs"
													>
														<Icon className="size-3.5 text-muted-foreground" />
														{t(opt.labelKey)}
													</DropdownMenuRadioItem>
												);
											})}
										</DropdownMenuRadioGroup>
										<DropdownMenuSeparator className="my-1" />
										<DropdownMenuLabel className="px-2 pt-1 pb-1 text-xs font-medium tracking-label text-muted-foreground/85">
											{t("sidebar.sorting")}
										</DropdownMenuLabel>
										<DropdownMenuRadioGroup
											value={sortMode}
											aria-label={t("sidebar.sorting")}
											onValueChange={(value) =>
												sessionMetaStore
													.getState()
													.setSortMode(value as SessionSortMode)
											}
										>
											{SORT_OPTIONS.map((opt) => {
												const Icon = opt.icon;
												return (
													<DropdownMenuRadioItem
														key={opt.id}
														value={opt.id}
														className="gap-2 rounded-md text-xs"
													>
														<Icon className="size-3.5 text-muted-foreground" />
														{t(opt.labelKey)}
													</DropdownMenuRadioItem>
												);
											})}
										</DropdownMenuRadioGroup>
									</DropdownMenuContent>
								</DropdownMenu>
							</>
						)}
					</div>
					<div>
						<HistorySearch
							inputRef={searchInputRef}
							query={searchQuery}
							onQuery={setSearchQuery}
							filter={archiveViewOpen ? "all" : filter}
							onFilter={setFilter}
							rows={archiveViewOpen ? [] : activeMatches}
							archiveCount={
								archiveViewOpen || normalizedQuery ? archiveMatches.length : 0
							}
						/>
					</div>
					{!archiveViewOpen && !flatView && (
						<AgentRailSurfaces className="-mx-0.5" />
					)}
				</div>
				<div className="agentero-scroll min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-1.5 pb-2">
					{flatView ? (
						<>
							{matchingRows.length === 0 && matchingArchive.length === 0 && (
								<Empty className="gap-1 px-2">
									<EmptyDescription>
										{archiveViewOpen && !normalizedQuery
											? t("archive.empty")
											: t("sidebar.noSearchResults")}
									</EmptyDescription>
									{(normalizedQuery ||
										(!archiveViewOpen && filter !== "all")) && (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => {
												setSearchQuery("");
												setFilter("all");
												searchInputRef.current?.focus();
											}}
										>
											{t("history.clearFilters")}
										</Button>
									)}
								</Empty>
							)}
							{matchingRows.map(renderMatch)}
							{!archiveViewOpen && matchingArchive.length > 0 && (
								<Marker className="gap-1.5 px-2 pt-2 text-xs font-medium">
									<MarkerIcon>
										<Archive className="size-3.5" />
									</MarkerIcon>
									<MarkerContent>{t("archive.title")}</MarkerContent>
									<span className="tabular-nums">{matchingArchive.length}</span>
								</Marker>
							)}
							{matchingArchive.map(renderMatch)}
						</>
					) : (
						<>
							{/* Pinned Section */}
							{pinnedRows.length > 0 ? (
								<div className="space-y-0.5 pb-1">
									<Marker className="h-7 gap-1.5 px-2.5 text-xs font-medium">
										<MarkerIcon>
											<Pin className="size-3.5" />
										</MarkerIcon>
										<MarkerContent>{t("sidebar.pinned")}</MarkerContent>
									</Marker>
									{pinnedRows.map((row) =>
										renderRowTree(row, 1, {
											showAgentLogo: true,
											showVaultSubtitle: vaultList.length > 1,
										}),
									)}
								</div>
							) : null}

							{/* Group By: Cross-Vault Project Tree */}
							{groupBy === "project"
								? vaultList.map((vp) => {
										const vKey = normalizeVaultKey(vp);
										const collapsed = Boolean(collapsedGroups[`vault:${vKey}`]);
										const isCurrent = matchesVault(currentVaultPath, vp);
										const vaultRows = activeRows.filter(
											(r) =>
												!r.pinned &&
												(matchesVault(vp, r.vaultPath) ||
													(!r.vaultPath && isCurrent)),
										);
										const vaultFolders = folders.filter(
											(f) =>
												matchesVault(vp, f.vaultPath) ||
												(!f.vaultPath && isCurrent),
										);
										const folderIds = new Set(vaultFolders.map((f) => f.id));
										const unfolderedRows = vaultRows.filter(
											(r) => !r.folderId || !folderIds.has(r.folderId),
										);
										const isLoading = loadingByVault.has(vKey);

										return (
											<Collapsible
												key={vKey}
												open={!collapsed}
												onOpenChange={() =>
													sessionMetaStore
														.getState()
														.toggleGroupCollapsed(`vault:${vKey}`)
												}
												className="space-y-0.5"
											>
												<div
													className={cn(
														"group flex h-7 w-full items-center gap-1 rounded-md pr-1",
														FILE_TREE_ROW_STATE,
													)}
													style={sidebarTreeIndentStyle(0)}
												>
													<CollapsibleTrigger className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-xs font-medium outline-none focus-visible:ring-1 focus-visible:ring-brand">
														<FileTreeDisclosureIcon
															isExpanded={!collapsed}
															icon={
																collapsed ? (
																	<Folder className="size-4 text-muted-foreground" />
																) : (
																	<FolderOpen className="size-4 text-muted-foreground" />
																)
															}
														/>
														<span className="min-w-0 truncate">
															{vaultDisplayName(vp)}
														</span>
														{isLoading && (
															<Spinner className="size-3 motion-reduce:animate-none" />
														)}
													</CollapsibleTrigger>
													<Button
														variant="ghost"
														size="icon-xs"
														aria-label={t("zen.newConversation")}
														onClick={() => newSlotFor({ vaultPath: vp })}
														className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100"
													>
														<Plus className="size-3.5" />
													</Button>
												</div>
												<CollapsibleContent
													className={GROUP_CONTENT}
													inert={collapsed}
												>
													{vaultFolders.map((folder) => {
														const fRows = vaultRows.filter(
															(r) => r.folderId === folder.id,
														);
														return (
															<FolderGroupView
																key={folder.id}
																folder={folder}
																depth={1}
																rows={fRows}
																renderRow={(r, d) =>
																	renderRowTree(r, d, {
																		showAgentLogo: true,
																	})
																}
															/>
														);
													})}
													{unfolderedRows.map((row) =>
														renderRowTree(row, 1, {
															showAgentLogo: true,
														}),
													)}
													{vaultRows.length === 0 &&
													vaultFolders.length === 0 &&
													!isLoading ? (
														<div
															className="py-1 text-xs text-muted-foreground"
															style={sidebarTreeIndentStyle(1)}
														>
															{t("history.empty")}
														</div>
													) : null}
												</CollapsibleContent>
											</Collapsible>
										);
									})
								: null}

							{/* Group By: Time Buckets */}
							{groupBy === "time"
								? (["today", "yesterday", "week", "earlier"] as const).map(
										(bucket) => {
											const bucketRows = activeRows.filter(
												(r) => !r.pinned && timeBucketKey(r.sortAt) === bucket,
											);
											if (bucketRows.length === 0) return null;
											const collapsed = Boolean(
												collapsedGroups[`time:${bucket}`],
											);
											return (
												<Collapsible
													key={bucket}
													open={!collapsed}
													onOpenChange={() =>
														sessionMetaStore
															.getState()
															.toggleGroupCollapsed(`time:${bucket}`)
													}
													className="space-y-0.5"
												>
													<CollapsibleTrigger
														className={cn(
															"group flex h-7 w-full items-center gap-1 rounded-md pr-1 text-left text-xs font-medium",
															FILE_TREE_ROW_STATE,
														)}
														style={sidebarTreeIndentStyle(0)}
													>
														<FileTreeDisclosureIcon
															isExpanded={!collapsed}
															icon={
																<Clock className="size-4 text-muted-foreground" />
															}
														/>
														<span className="flex-1 truncate">
															{t(`sidebar.time.${bucket}`)}
														</span>
													</CollapsibleTrigger>
													<CollapsibleContent
														className={GROUP_CONTENT}
														inert={collapsed}
													>
														{bucketRows.map((row) =>
															renderRowTree(row, 1, {
																showAgentLogo: true,
																showVaultSubtitle: vaultList.length > 1,
															}),
														)}
													</CollapsibleContent>
												</Collapsible>
											);
										},
									)
								: null}

							{/* Group By: Agent / Harness (reuses ZenHarnessSection 5-row progressive reveal) */}
							{groupBy === "agent"
								? agents.map((agent) => {
										const agentRows = activeRows.filter(
											(r) => !r.pinned && r.agentId === agent.id,
										);
										const isLoading = loadingByAgent.has(agent.id);
										return (
											<ZenHarnessSection
												key={agent.id}
												name={agent.name}
												template={agent.template}
												loading={isLoading}
												rows={agentRows}
												onNewSlot={() =>
													newSlotFor({
														agentId: agent.id,
														agentName: agent.name,
														agentTemplate: agent.template,
													})
												}
												renderRow={(row) =>
													renderRowTree(row, 1, {
														showAgentLogo: false,
														showVaultSubtitle: vaultList.length > 1,
													})
												}
											/>
										);
									})
								: null}
						</>
					)}
				</div>

				{!archiveViewOpen && (
					<div className="shrink-0 border-t border-sidebar-border/60 px-2 py-1.5">
						<Button
							variant="ghost"
							onClick={() => setArchiveViewOpen(true)}
							className="w-full justify-start gap-2 px-2 text-sm font-normal text-muted-foreground"
						>
							<Archive className="size-4" />
							{t("archive.title")}
							{archivedRows.length > 0 && (
								<Badge
									variant="secondary"
									className="ml-auto text-xs tabular-nums"
								>
									{archivedRows.length}
								</Badge>
							)}
						</Button>
					</div>
				)}
			</section>
		</TooltipProvider>
	);
}
