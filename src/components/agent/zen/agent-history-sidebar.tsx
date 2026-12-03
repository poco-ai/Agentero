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
	Bot,
	Clock,
	Folder,
	FolderOpen,
	FolderPlus,
	GitFork,
	MoreHorizontal,
	Pencil,
	Pin,
	PinOff,
	Plus,
	Search,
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
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useVaultStore } from "@/hooks/use-app-stores";
import {
	type AcpSessionInfo,
	type AgentTemplate,
	deleteSession,
} from "@/lib/agent/api";
import { focusAgentComposer } from "@/lib/agent/composer-focus";
import {
	rememberDismissedAcpSession,
	setUserHistoryTitle,
} from "@/lib/agent/history-title-cache";
import { focusOwnedAgentSession } from "@/lib/agent/open-owned-session";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import { invalidateHarnessHistory } from "@/lib/agent/session-history-cache";
import {
	lookupSessionMeta,
	normalizeVaultKey,
	type SessionFolder,
	type SessionGroupBy,
	sessionMetaKey,
	sessionMetaStore,
	useSessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { sessionHistoryItem } from "@/lib/agent/session-ref";
import { useZenStore, zenStore } from "@/lib/agent/zen-store";
import { notifyError } from "@/lib/core/notify";
import { cn } from "@/lib/core/utils";
import { vaultDisplayName } from "@/lib/vault";

type SidebarSessionRow = {
	key: string;
	metaKey: string;
	durableId: string;
	title: string;
	status: "running" | "failed" | null;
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

function SessionMenuItems({
	row,
	folders,
	inMenu,
	onStartRename,
	onTogglePin,
	onMoveFolder,
	onCreateFolderForRow,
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
	onCreateFolderForRow: () => void;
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
			{!row.archivedAt ? (
				<>
					<Sep />
					<Label className="text-[10px] font-medium text-muted-foreground">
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
					<Item onSelect={onCreateFolderForRow}>
						<FolderPlus className="mr-2 size-3.5" />
						<span>{t("sidebar.newFolder")}</span>
					</Item>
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
	onCreateFolder,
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
	onCreateFolder: (vaultPath: string | null, moveKey?: string) => void;
}) {
	const { t } = useTranslation("agent");
	const label = displayHistoryTitle(row.title, "") || t("zen.untitled");
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(label);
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

	const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
		if (!row.metaKey) return;
		event.dataTransfer.setData(DRAG_MIME, row.metaKey);
		event.dataTransfer.effectAllowed = "move";
	};

	const rowInner = (
		<div
			role="treeitem"
			aria-selected={row.active}
			tabIndex={-1}
			draggable={!editing && !row.archivedAt && Boolean(row.metaKey)}
			onDragStart={handleDragStart}
			className={cn(
				"apple-press group/row relative flex h-7 w-full items-center gap-1.5 rounded-md pr-1.5",
				row.active ? FILE_TREE_ROW_SELECTED_STATE : FILE_TREE_ROW_STATE,
			)}
			style={sidebarTreeIndentStyle(depth)}
		>
			{isSubagent && depth > 0 ? (
				<span
					aria-hidden
					className="pointer-events-none absolute top-0 bottom-0 w-px bg-foreground/[0.08]"
					style={{
						left: TREE_ROW_INSET_PX + (depth - 1) * TREE_ROW_INDENT_STEP_PX + 7,
					}}
				/>
			) : null}

			{row.status ? (
				<span
					role="img"
					aria-label={t(`history.status.${row.status}`)}
					className="relative flex size-4 shrink-0 items-center justify-center"
				>
					{row.status === "running" ? (
						<span className="absolute size-2.5 animate-ping rounded-full bg-brand/35 motion-reduce:hidden" />
					) : null}
					<span
						className={cn(
							"relative size-1.5 rounded-full",
							row.status === "running" ? "bg-brand" : "bg-destructive",
						)}
					/>
				</span>
			) : isSubagent ? (
				<Bot className="size-3.5 shrink-0 text-muted-foreground/75" />
			) : showAgentLogo && row.agentTemplate ? (
				<AgentLogo
					template={row.agentTemplate as AgentTemplate}
					className="size-3.5 shrink-0 opacity-80"
				/>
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
							row.status === "running" || row.active
								? "font-medium text-foreground"
								: "text-foreground/86",
						)}
					>
						{label}
					</span>
					{row.forkedFrom ? (
						<GitFork className="size-2.5 shrink-0 text-muted-foreground/65" />
					) : null}
					{showVaultSubtitle && row.vaultPath ? (
						<span className="max-w-16 shrink-0 truncate rounded-full bg-foreground/[0.055] px-1.5 py-0.5 text-[10px] text-muted-foreground transition-opacity duration-100 group-hover/row:opacity-0 group-focus-within/row:opacity-0">
							{vaultDisplayName(row.vaultPath)}
						</span>
					) : null}
				</button>
			)}

			{/* Resting timestamp yields smoothly to hover actions */}
			{!editing ? (
				<div className="relative flex shrink-0 items-center">
					{age ? (
						<span className="pr-0.5 text-caption tabular-nums text-muted-foreground/70 transition-opacity duration-100 group-hover/row:opacity-0 group-focus-within/row:opacity-0">
							{age}
						</span>
					) : null}
					<div className="absolute right-0 flex items-center gap-0.5 opacity-0 transition-opacity duration-100 group-hover/row:opacity-100 group-focus-within/row:opacity-100">
						{row.archivedAt ? (
							<button
								type="button"
								aria-label={t("archive.restore")}
								onClick={(e) => {
									e.stopPropagation();
									onRestore();
								}}
								className="apple-press flex size-5.5 items-center justify-center rounded-md text-muted-foreground hover:bg-background/85 hover:text-foreground"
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
								className="apple-press flex size-5.5 items-center justify-center rounded-md text-muted-foreground hover:bg-background/85 hover:text-foreground"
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
									className="apple-press flex size-5.5 items-center justify-center rounded-md text-muted-foreground hover:bg-background/85 hover:text-foreground"
								>
									<MoreHorizontal className="size-3.5" />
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
									onCreateFolderForRow={() =>
										onCreateFolder(row.vaultPath, row.metaKey)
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
					onCreateFolderForRow={() =>
						onCreateFolder(row.vaultPath, row.metaKey)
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
							<MoreHorizontal className="size-3" />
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
					"grid transition-[grid-template-rows,opacity] duration-150 ease-[var(--motion-ease-out)] motion-reduce:transition-none",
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
	const showSubagents = useSessionMetaStore((s) => s.showSubagents);
	const collapsedGroups = useSessionMetaStore((s) => s.collapsedGroups);

	const [searchQuery, setSearchQuery] = useState("");
	const [archiveViewOpen, setArchiveViewOpen] = useState(false);
	const [creatingFolderForVault, setCreatingFolderForVault] = useState<{
		vaultPath: string | null;
		moveKey?: string;
	} | null>(null);
	const [newFolderName, setNewFolderName] = useState("");
	const searchInputRef = useRef<HTMLInputElement>(null);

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
				if (document.activeElement?.closest("[data-agent-sidebar]")) {
					e.preventDefault();
					searchInputRef.current?.focus();
				}
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [active]);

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

			all.sort((a, b) => b.sortAt - a.sortAt);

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
			t,
		]);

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
		if (row.slotId) {
			zenStore.getState().activateSlot(row.slotId);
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

	const startCreateFolder = (vaultPath: string | null, moveKey?: string) => {
		setNewFolderName("");
		setCreatingFolderForVault({ vaultPath, moveKey });
	};

	const commitCreateFolder = () => {
		if (!creatingFolderForVault) return;
		const trimmed = newFolderName.trim();
		if (trimmed) {
			const folder = sessionMetaStore
				.getState()
				.createFolder(trimmed, creatingFolderForVault.vaultPath);
			if (creatingFolderForVault.moveKey) {
				sessionMetaStore
					.getState()
					.moveToFolder(creatingFolderForVault.moveKey, folder.id);
			}
		}
		setCreatingFolderForVault(null);
		setNewFolderName("");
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
				onCreateFolder={startCreateFolder}
			/>
			{showSubagents && row.children?.length
				? row.children.map((child) =>
						renderRowTree(child, depth + 1, { ...opts, isSubagent: true }),
					)
				: null}
		</div>
	);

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
						{/* Top Controls */}
						<div className="shrink-0 space-y-2 px-2 pt-2.5 pb-2">
							<div className="flex items-center gap-1.5">
								<button
									type="button"
									className="apple-press flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl bg-background/80 px-2.5 text-xs font-medium tracking-[-0.004em] text-foreground shadow-raised ring-1 ring-inset ring-foreground/[0.08] outline-none hover:bg-background focus-visible:ring-1 focus-visible:ring-brand"
									onClick={() => newSlotFor()}
								>
									<Plus className="size-3.5 shrink-0" aria-hidden />
									<span className="truncate">{t("zen.newConversation")}</span>
								</button>
								<Tooltip>
									<TooltipTrigger asChild>
										<button
											type="button"
											aria-label={t("sidebar.newFolder")}
											onClick={() => startCreateFolder(currentVaultPath)}
											className="apple-press flex size-8 shrink-0 items-center justify-center rounded-xl text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
										>
											<FolderPlus className="size-3.5" />
										</button>
									</TooltipTrigger>
									<TooltipContent side="bottom" className="text-xs">
										{t("sidebar.newFolder")}
									</TooltipContent>
								</Tooltip>
							</div>

							{/* Search + Sliding 3-Way macOS Segmented Control (motion-17) */}
							<div className="flex items-center gap-1.5">
								<div className="relative min-w-0 flex-1">
									<Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground/75" />
									<input
										ref={searchInputRef}
										value={searchQuery}
										onChange={(e) => setSearchQuery(e.target.value)}
										placeholder={t("sidebar.searchPlaceholder")}
										className="h-7.5 w-full rounded-lg bg-foreground/[0.045] pl-7.5 pr-6 text-xs text-foreground placeholder:text-muted-foreground/75 ring-1 ring-inset ring-foreground/[0.05] outline-none transition-colors focus-visible:bg-background focus-visible:ring-brand/50"
									/>
									{searchQuery ? (
										<button
											type="button"
											aria-label={t("edit.cancel")}
											onClick={() => setSearchQuery("")}
											className="apple-press absolute right-1.5 top-1.5 rounded-md p-0.5 text-muted-foreground hover:text-foreground"
										>
											<X className="size-3" />
										</button>
									) : null}
								</div>

								<div className="relative grid shrink-0 grid-cols-3 rounded-lg bg-foreground/[0.055] p-0.5 ring-1 ring-inset ring-foreground/[0.04]">
									<span
										aria-hidden
										className={cn(
											"pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-[calc((100%-4px)/3)] rounded-[6px] bg-background shadow-raised transition-transform duration-150 ease-[var(--motion-ease-out)] motion-reduce:transition-none",
											groupBy === "time" && "translate-x-full",
											groupBy === "agent" && "translate-x-[200%]",
										)}
									/>
									{(
										[
											{
												id: "project",
												icon: Folder,
												label: t("sidebar.groupByProject"),
											},
											{
												id: "time",
												icon: Clock,
												label: t("sidebar.groupByTime"),
											},
											{
												id: "agent",
												icon: Bot,
												label: t("sidebar.groupByAgent"),
											},
										] as const
									).map((opt) => {
										const Icon = opt.icon;
										const activeBtn = groupBy === opt.id;
										return (
											<Tooltip key={opt.id}>
												<TooltipTrigger asChild>
													<button
														type="button"
														aria-label={opt.label}
														onClick={() => cycleGroupBy(opt.id)}
														className={cn(
															"relative z-10 flex size-6.5 items-center justify-center rounded-[6px] transition-colors duration-100",
															activeBtn
																? "text-foreground"
																: "text-muted-foreground hover:text-foreground",
														)}
													>
														<Icon className="size-3.5" />
													</button>
												</TooltipTrigger>
												<TooltipContent side="bottom" className="text-xs">
													{opt.label}
												</TooltipContent>
											</Tooltip>
										);
									})}
								</div>
							</div>

							{/* Inline New Folder Creator */}
							{creatingFolderForVault ? (
								<div className="content-arrive flex items-center gap-1.5 rounded-xl bg-background/95 px-2.5 py-1.5 shadow-raised ring-1 ring-brand/50">
									<Folder className="size-3.5 shrink-0 text-brand" />
									<input
										ref={(el) => {
											el?.focus();
										}}
										value={newFolderName}
										onChange={(e) => setNewFolderName(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === "Enter") {
												e.preventDefault();
												commitCreateFolder();
											} else if (e.key === "Escape") {
												e.preventDefault();
												setCreatingFolderForVault(null);
											}
										}}
										placeholder={t("sidebar.folderNamePlaceholder")}
										className="h-5 min-w-0 flex-1 bg-transparent text-xs outline-none"
									/>
									<button
										type="button"
										onClick={commitCreateFolder}
										className="apple-press rounded-md bg-brand/12 px-2 py-0.5 text-caption font-medium text-brand hover:bg-brand/20"
									>
										{t("roles.save")}
									</button>
									<button
										type="button"
										onClick={() => setCreatingFolderForVault(null)}
										className="apple-press rounded-md p-0.5 text-muted-foreground hover:text-foreground"
									>
										<X className="size-3" />
									</button>
								</div>
							) : null}
						</div>

						{/* Scrollable Tree / Flat Search Body */}
						<div className="agentero-scroll min-h-0 flex-1 space-y-2 overflow-y-auto px-1.5 pb-2">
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
												<div className="space-y-0.5 border-t border-border/60 pt-2">
													<div className="flex items-center gap-1.5 px-2 pb-1 text-[11px] font-medium text-muted-foreground">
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
												className="flex h-7 items-center gap-1.5 pr-1 text-caption font-medium tracking-[0.015em] text-muted-foreground/85"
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
													<div key={vKey} className="space-y-0.5 pb-1">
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
																{isCurrent && vaultList.length > 1 ? (
																	<span className="size-1.5 shrink-0 rounded-full bg-brand" />
																) : null}
																{isLoading ? (
																	<Spinner className="ml-auto size-3 shrink-0" />
																) : null}
															</button>
															<div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-100 group-hover:opacity-100">
																<button
																	type="button"
																	aria-label={t("sidebar.newFolder")}
																	onClick={() => startCreateFolder(vp)}
																	className="apple-press flex size-5 items-center justify-center rounded-sm hover:bg-background/85"
																>
																	<FolderPlus className="size-3" />
																</button>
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
																"grid transition-[grid-template-rows,opacity] duration-150 ease-[var(--motion-ease-out)] motion-reduce:transition-none",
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
														<div key={bucket} className="space-y-0.5 pb-1">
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
																	"grid transition-[grid-template-rows,opacity] duration-150 ease-[var(--motion-ease-out)] motion-reduce:transition-none",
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

						{/* Sticky Translucent Bottom Bar: Archive View + Subagents Toggle */}
						<div className="apple-glass-footer flex shrink-0 items-center justify-between gap-1 px-2 py-1.5">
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
							<Tooltip>
								<TooltipTrigger asChild>
									<button
										type="button"
										aria-label={t("subagents.toggleTree")}
										onClick={() =>
											sessionMetaStore
												.getState()
												.setShowSubagents(!showSubagents)
										}
										className={cn(
											"apple-press flex size-7 items-center justify-center rounded-lg",
											showSubagents
												? "bg-foreground/[0.07] text-foreground"
												: "text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground",
										)}
									>
										<Bot className="size-3.5" />
									</button>
								</TooltipTrigger>
								<TooltipContent side="top" className="text-xs">
									{t("subagents.toggleTree")}
								</TooltipContent>
							</Tooltip>
						</div>
					</>
				)}
			</section>
		</TooltipProvider>
	);
}
