/**
 * Cross-Vault Multi-Project Agent Sidebar (OpenChamber-inspired):
 *  - Instant search (switches to flat ranked list + sticky Archived matches)
 *  - Grouping toggle: Project (Multi-Vault Tree) / Time / Agent
 *  - Pinned section
 *  - Custom collapsible folders per Vault with drag-and-drop filing
 *  - Nested Subagent child sessions with tree guides + visibility toggle
 *  - Hover-reveal & context menu actions: inline Rename, Pin, Move to Folder,
 *    Fork, Archive (with Undo toast), Delete
 *  - Sticky footer Archive view toggle (inspect archived read-only or Restore)
 */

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
	Pencil,
	Pin,
	PinOff,
	Plus,
	Search,
	SlidersHorizontal,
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
import { AgentLogo } from "@/components/agent/agent-logo";
import { AgentRailSurfaces } from "@/components/agent/zen/agent-rail-surfaces";
import { useZenMultiVaultHistory } from "@/components/agent/zen/use-zen-history";
import {
	openSessionSortTime,
	useZenOpenRows,
} from "@/components/agent/zen/use-zen-open-rows";
import { ZenHarnessSection } from "@/components/agent/zen/zen-session-list";
import { FileTreeDisclosureIcon } from "@/components/sidebar/file-tree/file-tree-primitives";
import {
	FILE_TREE_ROW_SELECTED_STATE,
	FILE_TREE_ROW_STATE,
	TREE_ROW_ACTION_SELECTED_STATE,
	TREE_ROW_ACTION_STATE,
	TREE_ROW_INDENT_STEP_PX,
	TREE_ROW_INSET_PX,
} from "@/components/sidebar/tree-row-styles";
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
import { agentDock } from "@/lib/agent/agent-dock-registry";
import {
	type AcpSessionInfo,
	type AgentTemplate,
	deleteSession,
} from "@/lib/agent/api";
import {
	rememberDismissedAcpSession,
	setUserHistoryTitle,
} from "@/lib/agent/history-title-cache";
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
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { vaultDisplayName } from "@/lib/vault";
import { focusAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { focusOwnedAgentSession } from "@/lib/workspace/agent/open-owned-session";

type SidebarSessionRow = {
	key: string;
	metaKey: string;
	durableId: string;
	title: string;
	status: "running" | "failed" | null;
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

function formatRelativeAge(ts: number): string {
	if (!ts || !Number.isFinite(ts)) return "";
	const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
	if (diffSec < 60) return "now";
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${days}d`;
	const months = Math.floor(days / 30);
	return `${months}mo`;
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

	const vaultKey = normalizeVaultKey(row.vaultPath);
	const matchingFolders = folders.filter(
		(f) => !f.vaultPath || f.vaultPath === vaultKey,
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
					<Label className="text-micro font-medium text-muted-foreground">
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

function SidebarSessionRowView({
	row,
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
	onDelete: () => void;
	reorder?: SessionReorder;
}) {
	const { t } = useTranslation("agent");
	const label = displayHistoryTitle(row.title, "") || t("zen.untitled");
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(label);
	const [dropSide, setDropSide] = useState<"before" | "after" | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!editing) setDraft(label);
	}, [label, editing]);

	useEffect(() => {
		if (editing) {
			inputRef.current?.focus();
			inputRef.current?.select();
		}
	}, [editing]);

	const commitRename = () => {
		setEditing(false);
		const trimmed = draft.trim();
		if (trimmed && trimmed !== label) {
			onRename(trimmed);
		}
	};

	const age = formatRelativeAge(row.sortAt);
	const canReorder = Boolean(reorder) && !isSubagent && !row.archivedAt;
	/**
	 * One marker per row: an open turn's dot outranks the completion dot, which
	 * replaces the harness mark once a reply finished while the row was off
	 * screen (and disappears as soon as the user opens the session).
	 */
	const marker: "running" | "failed" | "completed" | null =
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

	/** The row's own actions share one interaction tone so they invert together. */
	const actionState = row.active
		? TREE_ROW_ACTION_SELECTED_STATE
		: TREE_ROW_ACTION_STATE;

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
		if (!row.metaKey) return;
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
			draggable={!editing && !row.archivedAt && Boolean(row.metaKey)}
			onDragStart={handleDragStart}
			onDragOver={handleDragOver}
			onDragLeave={() => setDropSide(null)}
			onDrop={handleDrop}
			onDragEnd={() => {
				setDropSide(null);
				if (reorder) reorder.dragRef.current = null;
			}}
			className={cn(
				"apple-press group/row relative flex h-7 w-full items-center gap-1.5 rounded-md pr-1.5",
				row.active ? FILE_TREE_ROW_SELECTED_STATE : FILE_TREE_ROW_STATE,
			)}
			style={rowStyle}
		>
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

			{/* Leading column: brand mark in Vault/time groupings, status dot while
			    a turn runs, green dot for a reply the user has not opened yet.
			    Agent-grouped rows already carry their harness in the section
			    header, so they skip the slot entirely and line up with that
			    header's label instead of leaving an empty icon column. */}
			{showLeadingSlot ? (
				<span className="flex size-4 shrink-0 items-center justify-center">
					{marker ? (
						<span
							role="img"
							aria-label={t(`history.status.${marker}`)}
							className="relative flex size-4 items-center justify-center"
						>
							{marker === "running" ? (
								<span className="absolute size-2.5 animate-ping rounded-full bg-brand/35 motion-reduce:hidden" />
							) : null}
							<span
								className={cn(
									"relative size-1.5 rounded-full",
									marker === "running"
										? "bg-brand"
										: marker === "failed"
											? "bg-destructive"
											: "bg-success",
								)}
							/>
						</span>
					) : isSubagent ? (
						<Bot className="size-4" />
					) : row.agentTemplate ? (
						<AgentLogo
							template={row.agentTemplate as AgentTemplate}
							plain
							inheritColor={row.active}
							className="size-4"
							iconClassName="size-3.5"
						/>
					) : null}
				</span>
			) : null}

			{editing ? (
				<input
					ref={inputRef}
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					onBlur={commitRename}
					onKeyDown={(e) => {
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
					className="h-5.5 min-w-0 flex-1 rounded-md bg-background/95 px-1.5 text-xs text-foreground shadow-xs outline-none ring-1 ring-brand/60"
				/>
			) : (
				<button
					type="button"
					aria-current={row.active ? "true" : undefined}
					title={
						row.vaultPath
							? `${label} — ${vaultDisplayName(row.vaultPath)}`
							: label
					}
					onClick={onActivate}
					onDoubleClick={() => setEditing(true)}
					className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-xs tracking-[-0.004em] outline-none focus-visible:ring-1 focus-visible:ring-brand"
				>
					<span
						className={cn(
							"apple-fade-truncate min-w-0 flex-1",
							row.active
								? "font-medium text-inherit"
								: row.status === "running"
									? "font-medium text-foreground"
									: "text-foreground/86",
						)}
					>
						{label}
					</span>
					{trailingStatus && marker ? (
						<span
							role="img"
							aria-label={t(`history.status.${marker}`)}
							className="relative flex size-3 shrink-0 items-center justify-center"
						>
							{marker === "running" ? (
								<span className="absolute size-2 animate-ping rounded-full bg-brand/35 motion-reduce:hidden" />
							) : null}
							<span
								className={cn(
									"relative size-1.5 rounded-full",
									marker === "running"
										? "bg-brand"
										: marker === "failed"
											? "bg-destructive"
											: "bg-success",
								)}
							/>
						</span>
					) : null}
					{row.forkedFrom ? (
						<GitFork className="size-2.5 shrink-0 text-muted-foreground/65" />
					) : null}
					{showVaultSubtitle && row.vaultPath ? (
						<span className="max-w-16 shrink-0 truncate rounded-full bg-foreground/[0.055] px-1.5 py-0.5 text-micro text-muted-foreground transition-opacity duration-(--motion-duration-micro) group-hover/row:opacity-0 group-focus-within/row:opacity-0">
							{vaultDisplayName(row.vaultPath)}
						</span>
					) : null}
				</button>
			)}

			{/* The resting timestamp and the hover actions share one grid slot, so
			    the slot always reserves the wider of the two and the actions can
			    never sit on top of the session title. */}
			{!editing ? (
				<div className="grid shrink-0 items-center">
					{age ? (
						<span
							className={cn(
								"col-start-1 row-start-1 justify-self-end pr-0.5 text-caption tabular-nums transition-opacity duration-100 group-hover/row:opacity-0 group-focus-within/row:opacity-0",
								row.active
									? "text-sidebar-primary-foreground/70"
									: "text-muted-foreground/70",
							)}
						>
							{age}
						</span>
					) : null}
					<div className="col-start-1 row-start-1 flex items-center justify-self-end gap-0.5 opacity-0 transition-opacity duration-100 group-hover/row:opacity-100 group-focus-within/row:opacity-100">
						{row.archivedAt ? (
							<button
								type="button"
								aria-label={t("archive.restore")}
								onClick={(e) => {
									e.stopPropagation();
									onRestore();
								}}
								className={cn(
									"apple-press flex size-5.5 items-center justify-center rounded-md",
									actionState,
								)}
							>
								<ArchiveRestore className="size-3" />
							</button>
						) : (
							<button
								type="button"
								aria-label={t("archive.action")}
								onClick={(e) => {
									e.stopPropagation();
									onArchive();
								}}
								className={cn(
									"apple-press flex size-5.5 items-center justify-center rounded-md",
									actionState,
								)}
							>
								<Archive className="size-3" />
							</button>
						)}
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<button
									type="button"
									aria-label={t("sessionMenu.more")}
									onClick={(e) => e.stopPropagation()}
									className={cn(
										"apple-press flex size-5.5 items-center justify-center rounded-md",
										actionState,
									)}
								>
									<Ellipsis className="size-3.5" />
								</button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="end"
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
									onDelete={onDelete}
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
			<ContextMenuContent className="apple-glass-popover w-44 rounded-xl border-foreground/[0.08] p-1">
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
					onDelete={onDelete}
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

	useEffect(() => {
		if (!editing) setDraft(folder.name);
	}, [folder.name, editing]);

	useEffect(() => {
		if (editing) {
			inputRef.current?.focus();
			inputRef.current?.select();
		}
	}, [editing]);

	const commitRename = () => {
		setEditing(false);
		const trimmed = draft.trim();
		if (trimmed && trimmed !== folder.name) {
			sessionMetaStore.getState().renameFolder(folder.id, trimmed);
		}
	};

	return (
		<div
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
				<button
					type="button"
					onClick={() =>
						sessionMetaStore.getState().toggleFolderCollapsed(folder.id)
					}
					className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-brand"
				>
					<FileTreeDisclosureIcon
						isExpanded={!folder.collapsed}
						icon={
							folder.collapsed ? (
								<Folder className="size-4 text-muted-foreground" />
							) : (
								<FolderOpen className="size-4 text-muted-foreground" />
							)
						}
					/>
					{editing ? (
						<input
							ref={inputRef}
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
							onClick={(e) => e.stopPropagation()}
							onBlur={commitRename}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									commitRename();
								} else if (e.key === "Escape") {
									e.preventDefault();
									setDraft(folder.name);
									setEditing(false);
								}
							}}
							className="h-5 min-w-0 flex-1 rounded-md bg-background/95 px-1.5 text-xs text-foreground shadow-xs outline-none ring-1 ring-brand/60"
						/>
					) : (
						<span className="min-w-0 flex-1 truncate font-medium tracking-[-0.004em]">
							{folder.name}
						</span>
					)}
				</button>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							aria-label={t("sessionMenu.more")}
							className="apple-press flex size-5 items-center justify-center rounded-sm opacity-0 transition-opacity group-hover:opacity-100 hover:bg-background/80"
						>
							<Ellipsis className="size-3" />
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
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
			<div
				className={cn(
					"grid transition-[grid-template-rows,opacity] duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:transition-none",
					folder.collapsed
						? "grid-rows-[0fr] opacity-0"
						: "grid-rows-[1fr] opacity-100",
				)}
			>
				<div className="overflow-hidden">
					<div className="space-y-0.5 py-0.5">
						{rows.map((row) => renderRow(row, depth + 1))}
					</div>
				</div>
			</div>
		</div>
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
	const [searchOpen, setSearchOpen] = useState(false);
	const [archiveViewOpen, setArchiveViewOpen] = useState(false);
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
			const key = normalizeVaultKey(candidate);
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

	// Cmd/Ctrl+F focuses sidebar search while in Agent mode.
	useEffect(() => {
		if (!active) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
				if (
					searchOpen ||
					document.activeElement?.closest("[data-agent-sidebar]")
				) {
					e.preventDefault();
					setSearchOpen(true);
				}
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [active, searchOpen]);

	useEffect(() => {
		if (searchOpen) searchInputRef.current?.focus();
	}, [searchOpen]);

	// Build unified flat row list (open tabs + multi-vault ACP history).
	const { activeRows, archivedRows, loadingByVault, loadingByAgent } =
		useMemo(() => {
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
			const historySectionsAdapter = multiSections.map((s) => ({
				agent: s.agent,
				sessions: s.sessions,
				loading: s.loading,
			}));

			for (const row of openRows) {
				const slot = slotById.get(row.slotId);
				const agentId = row.agentId ?? slot?.agent.id ?? null;
				const agent = agentId ? agentById.get(agentId) : undefined;
				const durableId =
					row.providerSessionId?.trim() || row.sessionId || row.slotId;
				const metaKey = sessionMetaKey(agentId, durableId);
				const meta = lookupSessionMeta(metaEntries, agentId, durableId);
				const rowVault =
					slot?.vaultPath ?? meta?.vaultPath ?? currentVaultPath ?? null;

				if (row.sessionId) openIds.add(row.sessionId);
				if (row.providerSessionId) openIds.add(row.providerSessionId);
				if (row.pendingId) openIds.add(row.pendingId);

				all.push({
					key: `open:${row.slotId}:${row.sessionId ?? "draft"}`,
					metaKey,
					durableId,
					title: row.title,
					status:
						row.status === "running"
							? "running"
							: row.status === "failed"
								? "failed"
								: null,
					unviewed: hasPendingCompletion(meta),
					sortAt: openSessionSortTime(row, historySectionsAdapter),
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
					if (openIds.has(session.sessionId)) continue;
					const dedupeKey = `${sec.agent.id}::${session.sessionId}`;
					if (seenHistory.has(dedupeKey)) continue;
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

			// Nest child subagent sessions under their parent when parent is visible.
			const byDurable = new Map<string, SidebarSessionRow>();
			for (const row of all) {
				if (!row.archivedAt) byDurable.set(row.durableId, row);
			}
			const activeRoots: SidebarSessionRow[] = [];
			const archived: SidebarSessionRow[] = [];
			for (const row of all) {
				if (row.archivedAt) {
					archived.push(row);
					continue;
				}
				if (row.parentSessionId && byDurable.has(row.parentSessionId)) {
					const parent = byDurable.get(row.parentSessionId);
					if (parent && parent !== row) {
						parent.children = parent.children
							? [...parent.children, row]
							: [row];
						continue;
					}
				}
				activeRoots.push(row);
			}

			return {
				activeRows: activeRoots,
				archivedRows: archived,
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
			const current = activeRows
				.flatMap((row) => [row, ...(row.children ?? [])])
				.find((row) => row.active);
			if (!current?.metaKey || !current.unviewed) return;
			sessionMetaStore.getState().markSessionSeen(current.metaKey);
		};
		markOnScreen();
		window.addEventListener("focus", markOnScreen);
		return () => window.removeEventListener("focus", markOnScreen);
	}, [active, activeRows]);

	const defaultAgent = agents[0] ?? null;

	const newSlotFor = (opts?: {
		agentId?: string | null;
		agentName?: string | null;
		agentTemplate?: string | null;
		vaultPath?: string | null;
	}) => {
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
		if (row.slotId) closeRow(row);
		if (row.agentId) {
			rememberDismissedAcpSession(row.agentId, row.durableId);
			try {
				await deleteSession({
					agentId: row.agentId,
					sessionId: row.durableId,
					vaultPath: row.vaultPath ?? undefined,
				});
			} catch (error) {
				notifyError(
					error instanceof Error ? error.message : t("history.deleteFailed"),
				);
			}
			invalidateHarnessHistory(row.agentId);
			void refreshHistory();
		}
	};

	// Search filtering (flat ranked list + archived matches at bottom).
	const normalizedQuery = searchQuery.trim().toLowerCase();
	const searchMatches = useMemo(() => {
		if (!normalizedQuery) return null;
		const matchRow = (row: SidebarSessionRow) => {
			const title = (displayHistoryTitle(row.title, "") || "").toLowerCase();
			const agent = row.agentName.toLowerCase();
			const vault = row.vaultPath
				? vaultDisplayName(row.vaultPath).toLowerCase()
				: "";
			return (
				title.includes(normalizedQuery) ||
				agent.includes(normalizedQuery) ||
				vault.includes(normalizedQuery)
			);
		};
		const activeFlat: SidebarSessionRow[] = [];
		for (const row of activeRows) {
			if (matchRow(row)) activeFlat.push(row);
			if (row.children) {
				for (const child of row.children) {
					if (matchRow(child)) activeFlat.push(child);
				}
			}
		}
		const archivedFlat = archivedRows.filter(matchRow);
		return { activeFlat, archivedFlat };
	}, [normalizedQuery, activeRows, archivedRows]);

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

	const manualReorderEnabled = sortMode === "manual" && !searchMatches;

	const reorderSession = (
		draggedKey: string,
		target: SidebarSessionRow,
		side: "before" | "after",
	) => {
		const containerKey = sessionContainerKey(target);
		const keys = activeRows
			.filter(
				(row) =>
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
				onDelete={() => void deleteRow(row)}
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
			{row.children?.length
				? row.children.map((child) =>
						renderRowTree(child, depth + 1, { ...opts, isSubagent: true }),
					)
				: null}
		</div>
	);

	const cycleGroupBy = (next: SessionGroupBy) => {
		sessionMetaStore.getState().setGroupBy(next);
	};

	return (
		<TooltipProvider delayDuration={300}>
			<section
				data-agent-sidebar
				className="flex h-full min-h-0 w-full flex-col bg-sidebar/60"
				aria-label={t("zen.title")}
			>
				{archiveViewOpen ? (
					/* Archive Drawer View */
					<div className="content-arrive flex h-full min-h-0 flex-col">
						<div className="apple-glass-bar flex shrink-0 items-center justify-between gap-1 px-2.5 py-2">
							<button
								type="button"
								onClick={() => setArchiveViewOpen(false)}
								className="apple-press inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium tracking-[-0.004em] text-foreground hover:bg-foreground/[0.06]"
							>
								<ArrowLeft className="size-3.5" />
								<span>{t("archive.title")}</span>
							</button>
							<span className="rounded-full bg-foreground/[0.06] px-2 py-0.5 text-caption font-medium tabular-nums text-muted-foreground">
								{archivedRows.length}
							</span>
						</div>
						<div className="shrink-0 px-2 pt-2 pb-1">
							<div className="relative">
								<Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground/75" />
								<input
									value={searchQuery}
									onChange={(e) => setSearchQuery(e.target.value)}
									placeholder={t("sidebar.searchPlaceholder")}
									className="h-7.5 w-full rounded-lg bg-foreground/[0.045] pl-7.5 pr-6 text-xs text-foreground placeholder:text-muted-foreground/75 ring-1 ring-inset ring-foreground/[0.05] outline-none transition-colors focus-visible:bg-background focus-visible:ring-brand/50"
								/>
								{searchQuery ? (
									<button
										type="button"
										onClick={() => setSearchQuery("")}
										className="apple-press absolute right-1.5 top-1.5 rounded-md p-0.5 text-muted-foreground hover:text-foreground"
									>
										<X className="size-3" />
									</button>
								) : null}
							</div>
						</div>
						<div className="agentero-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 py-1.5">
							{(searchMatches ? searchMatches.archivedFlat : archivedRows)
								.length === 0 ? (
								<div className="px-3 py-8 text-center text-xs text-muted-foreground">
									{t("archive.empty")}
								</div>
							) : (
								(searchMatches ? searchMatches.archivedFlat : archivedRows).map(
									(row) =>
										renderRowTree(row, 0, {
											showAgentLogo: true,
											showVaultSubtitle: vaultList.length > 1,
										}),
								)
							)}
						</div>
					</div>
				) : (
					/* Primary Multi-Project Sidebar View */
					<>
						{/* Top Controls: new session, search toggle and view options,
						    with the pinned surfaces underneath */}
						<div className="shrink-0 px-1.5 pt-2.5 pb-2 [&:has(nav)]:pb-1.5">
							<div className="flex items-center gap-1.5 px-0.5">
								{searchOpen ? (
									<div className="relative min-w-0 flex-1">
										<Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground/75" />
										<input
											ref={searchInputRef}
											value={searchQuery}
											onChange={(e) => setSearchQuery(e.target.value)}
											onBlur={() => {
												if (!searchQuery.trim()) setSearchOpen(false);
											}}
											onKeyDown={(e) => {
												if (e.key === "Escape") {
													e.preventDefault();
													setSearchQuery("");
													setSearchOpen(false);
												}
											}}
											placeholder={t("sidebar.searchPlaceholder")}
											aria-label={t("sidebar.searchSessions")}
											className="h-8 w-full rounded-lg bg-foreground/[0.045] pl-7.5 pr-7 text-xs text-foreground placeholder:text-muted-foreground/75 ring-1 ring-inset ring-foreground/[0.05] outline-none transition-colors focus-visible:bg-background focus-visible:ring-brand/50"
										/>
										{searchQuery ? (
											<button
												type="button"
												aria-label={t("edit.cancel")}
												onMouseDown={(e) => e.preventDefault()}
												onClick={() => {
													setSearchQuery("");
													setSearchOpen(false);
												}}
												className="apple-press absolute right-1.5 top-1.5 rounded-md p-0.5 text-muted-foreground hover:text-foreground"
											>
												<X className="size-3" />
											</button>
										) : null}
									</div>
								) : (
									<button
										type="button"
										className="apple-press flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl bg-sidebar-primary/75 px-2.5 text-xs font-semibold tracking-[-0.004em] text-sidebar-primary-foreground shadow-raised outline-none transition-[background-color,transform] duration-100 hover:bg-sidebar-primary/85 focus-visible:ring-2 focus-visible:ring-brand/70"
										onClick={() => newSlotFor()}
									>
										<Plus className="size-3.5 shrink-0" aria-hidden />
										<span className="truncate">{t("zen.newConversation")}</span>
									</button>
								)}

								{!searchOpen ? (
									<Tooltip>
										<TooltipTrigger asChild>
											<button
												type="button"
												aria-label={t("sidebar.searchSessions")}
												onClick={() => setSearchOpen(true)}
												className="apple-press flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/70"
											>
												<Search className="size-4" />
											</button>
										</TooltipTrigger>
										<TooltipContent side="bottom" className="text-xs">
											{t("sidebar.searchSessions")}
										</TooltipContent>
									</Tooltip>
								) : null}

								<DropdownMenu>
									<Tooltip>
										<TooltipTrigger asChild>
											<DropdownMenuTrigger asChild>
												<button
													type="button"
													aria-label={t("sidebar.viewOptions")}
													className="apple-press flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/70 data-[state=open]:bg-foreground/[0.08] data-[state=open]:text-foreground"
												>
													<SlidersHorizontal className="size-4" />
												</button>
											</DropdownMenuTrigger>
										</TooltipTrigger>
										<TooltipContent side="bottom" className="text-xs">
											{t("sidebar.viewOptions")}
										</TooltipContent>
									</Tooltip>
									<DropdownMenuContent
										align="end"
										className="apple-glass-popover w-52 rounded-xl border-foreground/[0.08] p-1"
									>
										<DropdownMenuLabel className="px-2 pt-1 pb-1 text-micro font-medium tracking-label text-muted-foreground/85">
											{t("sidebar.grouping")}
										</DropdownMenuLabel>
										<DropdownMenuRadioGroup
											value={groupBy}
											aria-label={t("sidebar.grouping")}
											onValueChange={(value) =>
												cycleGroupBy(value as SessionGroupBy)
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
										<DropdownMenuLabel className="px-2 pt-1 pb-1 text-micro font-medium tracking-label text-muted-foreground/85">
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
							</div>
							<AgentRailSurfaces className="mt-1.5" />
						</div>

						{/* Scrollable Tree / Flat Search Body */}
						<div className="agentero-scroll min-h-0 flex-1 space-y-1 overflow-y-auto px-1.5 pb-2">
							{searchMatches ? (
								/* Flat Ranked Search Results + Sticky Archived Block */
								<div className="space-y-2">
									{searchMatches.activeFlat.length === 0 &&
									searchMatches.archivedFlat.length === 0 ? (
										<div className="px-3 py-8 text-center text-xs text-muted-foreground">
											{t("sidebar.noSearchResults")}
										</div>
									) : (
										<>
											{searchMatches.activeFlat.length > 0 ? (
												<div className="space-y-0.5">
													{searchMatches.activeFlat.map((row) =>
														renderRowTree(row, 0, {
															showAgentLogo: true,
															showVaultSubtitle: vaultList.length > 1,
														}),
													)}
												</div>
											) : null}
											{searchMatches.archivedFlat.length > 0 ? (
												<div className="space-y-0.5 border-t border-(--hairline) pt-2">
													<div className="flex items-center gap-1.5 px-2 pb-1 text-caption font-medium text-muted-foreground">
														<Archive className="size-3" />
														<span>{t("archive.title")}</span>
														<span className="tabular-nums">
															({searchMatches.archivedFlat.length})
														</span>
													</div>
													{searchMatches.archivedFlat.map((row) =>
														renderRowTree(row, 0, {
															showAgentLogo: true,
															showVaultSubtitle: vaultList.length > 1,
														}),
													)}
												</div>
											) : null}
										</>
									)}
								</div>
							) : (
								<>
									{/* Pinned Section */}
									{pinnedRows.length > 0 ? (
										<div className="space-y-0.5 pb-1">
											<div
												className="flex h-7 items-center gap-1.5 pr-1 text-caption font-medium tracking-label text-muted-foreground/85"
												style={sidebarTreeIndentStyle(0)}
											>
												<Pin className="size-3.5 shrink-0" />
												<span>{t("sidebar.pinned")}</span>
											</div>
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
												const collapsed = Boolean(
													collapsedGroups[`vault:${vKey}`],
												);
												const isCurrent =
													normalizeVaultKey(currentVaultPath) === vKey;
												const vaultRows = activeRows.filter(
													(r) =>
														!r.pinned &&
														(normalizeVaultKey(r.vaultPath) === vKey ||
															(!r.vaultPath && isCurrent)),
												);
												const vaultFolders = folders.filter(
													(f) =>
														f.vaultPath === vKey || (!f.vaultPath && isCurrent),
												);
												const folderIds = new Set(
													vaultFolders.map((f) => f.id),
												);
												const unfolderedRows = vaultRows.filter(
													(r) => !r.folderId || !folderIds.has(r.folderId),
												);
												const isLoading = loadingByVault.has(vKey);

												return (
													<div key={vKey} className="space-y-0.5">
														<div
															className={cn(
																"group flex h-7 w-full items-center gap-1 rounded-md pr-1",
																FILE_TREE_ROW_STATE,
															)}
															style={sidebarTreeIndentStyle(0)}
														>
															<button
																type="button"
																onClick={() =>
																	sessionMetaStore
																		.getState()
																		.toggleGroupCollapsed(`vault:${vKey}`)
																}
																className="flex h-full min-w-0 flex-1 items-center gap-1 text-left text-xs font-medium outline-none focus-visible:ring-1 focus-visible:ring-brand"
															>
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
															</button>
															<div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-100 group-hover:opacity-100">
																<button
																	type="button"
																	aria-label={t("zen.newConversation")}
																	onClick={() => newSlotFor({ vaultPath: vp })}
																	className="apple-press flex size-5 items-center justify-center rounded-sm hover:bg-background/85"
																>
																	<Plus className="size-3.5" />
																</button>
															</div>
														</div>

														<div
															className={cn(
																"grid transition-[grid-template-rows,opacity] duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:transition-none",
																collapsed
																	? "grid-rows-[0fr] opacity-0"
																	: "grid-rows-[1fr] opacity-100",
															)}
														>
															<div className="overflow-hidden">
																<div className="space-y-0.5 pt-0.5">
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
																			className="py-1 text-caption text-muted-foreground/65"
																			style={sidebarTreeIndentStyle(1)}
																		>
																			{t("history.empty")}
																		</div>
																	) : null}
																</div>
															</div>
														</div>
													</div>
												);
											})
										: null}

									{/* Group By: Time Buckets */}
									{groupBy === "time"
										? (["today", "yesterday", "week", "earlier"] as const).map(
												(bucket) => {
													const bucketRows = activeRows.filter(
														(r) =>
															!r.pinned && timeBucketKey(r.sortAt) === bucket,
													);
													if (bucketRows.length === 0) return null;
													const collapsed = Boolean(
														collapsedGroups[`time:${bucket}`],
													);
													return (
														<div key={bucket} className="space-y-0.5">
															<button
																type="button"
																onClick={() =>
																	sessionMetaStore
																		.getState()
																		.toggleGroupCollapsed(`time:${bucket}`)
																}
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
															</button>
															<div
																className={cn(
																	"grid transition-[grid-template-rows,opacity] duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:transition-none",
																	collapsed
																		? "grid-rows-[0fr] opacity-0"
																		: "grid-rows-[1fr] opacity-100",
																)}
															>
																<div className="overflow-hidden">
																	<div className="space-y-0.5 pt-0.5">
																		{bucketRows.map((row) =>
																			renderRowTree(row, 1, {
																				showAgentLogo: true,
																				showVaultSubtitle: vaultList.length > 1,
																			}),
																		)}
																	</div>
																</div>
															</div>
														</div>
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

						{/* Sticky Translucent Bottom Bar: Archive View */}
						<div className="apple-glass-footer flex shrink-0 items-center gap-1 px-2 py-1.5">
							<button
								type="button"
								onClick={() => setArchiveViewOpen(true)}
								className="apple-press inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
							>
								<Archive className="size-3.5" />
								<span>{t("archive.title")}</span>
								{archivedRows.length > 0 ? (
									<span className="rounded-full bg-foreground/[0.07] px-1.5 py-0.2 text-caption font-medium tabular-nums">
										{archivedRows.length}
									</span>
								) : null}
							</button>
						</div>
					</>
				)}
			</section>
		</TooltipProvider>
	);
}
