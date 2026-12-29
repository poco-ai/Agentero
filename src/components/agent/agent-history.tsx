import { History, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import {
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
	type HistoryStatus,
	hydrateSessionTitles,
	mergeImportedSessions,
	renameHistorySessionTitle,
} from "@/components/agent/hooks/use-agent-history";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverContent,
	PopoverDescription,
	PopoverHeader,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	useAgentSessionStore,
	useAgentSessionStoreApi,
} from "@/hooks/use-agent-scope";
import { useSessionMetaStore } from "@/hooks/use-app-stores";
import { useImeGuard } from "@/hooks/use-ime-guard";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import type { AcpDeleteSessionResult, AcpSessionInfo } from "@/lib/agent/api";
import {
	type ChatLine,
	type ChatSessionHistoryItem,
	isBackgroundWorkflowHistoryTitle,
} from "@/lib/agent/chat-state";
import {
	applyHistoryEdits,
	applyListedHistoryTitles,
	historyEditSnapshot,
	isSessionIdPrefixTitle,
	subscribeHistoryEdits,
} from "@/lib/agent/history-title-cache";
import { localSessionsForAgent } from "@/lib/agent/local-session-rows";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import {
	cachedHarnessHistory,
	fetchHarnessHistory,
	invalidateHarnessHistory,
	recentHarnessSessions,
} from "@/lib/agent/session-history-cache";

import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";

function isHistoryDeleteConfirm(target: EventTarget | null): boolean {
	return (
		target instanceof Element &&
		Boolean(target.closest("[data-history-delete-confirm]"))
	);
}

const HISTORY_STATUS_DOT = {
	running: "bg-primary motion-safe:animate-pulse",
	failed: "bg-destructive",
	cancelled: "bg-muted-foreground",
} as const;

/** First user line text — the fallback label for untitled sessions. */
function firstUserLineText(item: ChatSessionHistoryItem): string {
	return (
		item.lines.find(
			(line): line is Extract<ChatLine, { kind: "user" }> =>
				line.kind === "user",
		)?.text ?? ""
	);
}

function historyRowLabel(
	item: ChatSessionHistoryItem,
	untitled: string,
): string {
	const providerId = item.providerSessionId?.trim() || "";
	const storedTitle =
		isSessionIdPrefixTitle(item.title, item.id) ||
		(providerId !== "" && isSessionIdPrefixTitle(item.title, providerId))
			? ""
			: item.title;
	// An id prefix reads as noise, so a row without a title says so instead.
	return (
		displayHistoryTitle(storedTitle || firstUserLineText(item) || "") ||
		untitled
	);
}

/**
 * Primitive fingerprint of everything the history rows render. Stream flushes
 * swap the sessions array (only `lines` change) without touching this string,
 * so the popover list skips those re-renders; create/delete/rename/status and
 * label-fallback changes still produce a new string.
 */
function sessionListFingerprint(sessions: ChatSessionHistoryItem[]): string {
	return sessions
		.map(
			(item) =>
				`${item.agentId}\t${item.id}\t${item.providerSessionId ?? ""}\t${item.title}\t${item.status}\t${item.startedAt}\t${firstUserLineText(item)}`,
		)
		.join("\n");
}

/** Combine local store sessions (scoped to `agentId`) with externally listed rows. */
export function mergeSidebarHistorySessions({
	separateHistory,
	localSessions,
	listed,
	agentId,
}: {
	separateHistory: boolean;
	localSessions: AgentSessionRecord[];
	listed: AgentSessionRecord[];
	agentId: string | null;
}): AgentSessionRecord[] {
	const local = localSessions.filter((item) => item.agentId === agentId);
	if (!separateHistory) return local;
	const ids = new Set(
		local.flatMap((item) => [item.id, item.providerSessionId].filter(Boolean)),
	);
	return [
		...local,
		...listed.filter(
			(item) => !ids.has(item.id) && !ids.has(item.providerSessionId),
		),
	];
}

export function HistorySessionList({
	sessionHistory,
	activeTabId,
	submitting,
	onOpen,
	onDelete,
}: {
	sessionHistory: ChatSessionHistoryItem[];
	activeTabId: string;
	submitting: boolean;
	onOpen: (item: ChatSessionHistoryItem) => void;
	onDelete: (item: ChatSessionHistoryItem) => Promise<AcpDeleteSessionResult>;
}) {
	const { t } = useTranslation(["agent", "common"]);
	const sessionStore = useAgentSessionStoreApi();
	const [renameTarget, setRenameTarget] =
		useState<ChatSessionHistoryItem | null>(null);
	const [renameTitle, setRenameTitle] = useState("");
	const [deleteTarget, setDeleteTarget] =
		useState<ChatSessionHistoryItem | null>(null);
	const [deleting, setDeleting] = useState(false);
	// compositionend can fire before the confirming Enter (see useImeGuard).
	const { isBlockedByIme, compositionProps } = useImeGuard();

	// Rename-dialog keystrokes re-render this component; don't relabel every row.
	const untitled = t("history.untitled");
	const labels = useMemo(
		() => sessionHistory.map((item) => historyRowLabel(item, untitled)),
		[sessionHistory, untitled],
	);
	if (sessionHistory.length === 0) {
		return (
			<p className="px-3 py-4 text-muted-foreground text-sm leading-none">
				{t("history.empty")}
			</p>
		);
	}

	const beginRename = (item: ChatSessionHistoryItem) => {
		setRenameTarget(item);
		setRenameTitle(historyRowLabel(item, t("history.untitled")));
	};

	const confirmRename = () => {
		if (!renameTarget) return;
		const next = renameHistorySessionTitle(
			renameTarget,
			renameTitle,
			sessionStore,
		);
		if (!next) return;
		setRenameTarget(null);
	};

	const confirmDelete = async () => {
		if (!deleteTarget || deleting) return;
		setDeleting(true);
		try {
			const result = await onDelete(deleteTarget);
			setDeleteTarget(null);
			if (result.agentError) {
				notifyError(t("history.deleteAgentFailed"), {
					description: result.agentError,
				});
			}
		} catch (error) {
			notifyError(errorText(error) || t("history.deleteFailed"));
		} finally {
			setDeleting(false);
		}
	};

	return (
		<>
			<div className="max-h-72 overflow-y-auto p-1.5">
				{sessionHistory.map((item, index) => {
					const isActive = item.id === activeTabId;
					const label = labels[index];
					const statusDot =
						item.status === "completed"
							? null
							: HISTORY_STATUS_DOT[item.status];
					const statusLabel = t(`history.status.${item.status}`);
					return (
						<div key={item.id} className="group relative">
							<button
								type="button"
								disabled={submitting}
								className={cn(
									"flex w-full flex-col gap-1 rounded-md py-2 pr-14 pl-2 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
									isActive
										? "bg-muted text-foreground"
										: "group-hover:bg-muted/70 focus-visible:bg-muted/70",
								)}
								onClick={() => onOpen(item)}
							>
								<span className="flex min-w-0 items-start gap-1.5">
									{statusDot ? (
										<span
											className="mt-1 inline-flex size-3 shrink-0 items-center justify-center"
											title={statusLabel}
										>
											<span
												role="img"
												aria-label={statusLabel}
												className={cn("size-1.5 rounded-full", statusDot)}
											/>
										</span>
									) : null}
									<span className="min-w-0 truncate font-medium text-sm leading-snug">
										{label}
									</span>
								</span>
								<span className="text-muted-foreground text-xs leading-none">
									{item.startedAt}
								</span>
							</button>
							<div
								className={cn(
									"pointer-events-none absolute inset-y-0 right-1 z-10 my-auto flex items-center",
									"group-hover:pointer-events-auto",
									"has-[:focus-visible]:pointer-events-auto",
									"has-[[data-state=open]]:pointer-events-auto",
								)}
							>
								<button
									type="button"
									className={cn(
										// No translate: Button's active:translate-y-px would jump the icon.
										"flex size-6 items-center justify-center rounded-[min(var(--radius-md),10px)] text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
										"group-hover:opacity-100",
										"focus-visible:opacity-100",
										"disabled:pointer-events-none",
									)}
									aria-label={t("history.rename")}
									title={t("history.rename")}
									disabled={submitting || deleting}
									onClick={() => beginRename(item)}
								>
									<Pencil className="size-3" aria-hidden />
								</button>
								<Popover
									open={deleteTarget?.id === item.id}
									onOpenChange={(open) => {
										if (deleting) return;
										setDeleteTarget(open ? item : null);
									}}
								>
									<PopoverTrigger asChild>
										<button
											type="button"
											className={cn(
												"flex size-6 items-center justify-center rounded-[min(var(--radius-md),10px)] text-muted-foreground opacity-0 transition-opacity hover:bg-destructive/10 hover:text-destructive focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:opacity-100",
												"group-hover:opacity-100",
												"focus-visible:opacity-100",
												"disabled:pointer-events-none",
											)}
											aria-label={t("history.delete")}
											title={t("history.delete")}
											disabled={submitting || deleting}
										>
											<Trash2 className="size-3" aria-hidden />
										</button>
									</PopoverTrigger>
									<PopoverContent
										data-history-delete-confirm=""
										side="bottom"
										align="end"
										className="z-(--z-modal) w-44 gap-2 p-2.5"
									>
										<p className="font-medium text-sm leading-snug">
											{t("history.deleteConfirmTitle")}
										</p>
										<div className="flex justify-end gap-1">
											<Button
												type="button"
												size="xs"
												variant="ghost"
												disabled={deleting}
												onClick={() => setDeleteTarget(null)}
											>
												{t("common:cancel")}
											</Button>
											<Button
												type="button"
												size="xs"
												variant="destructive"
												disabled={deleting}
												onClick={() => void confirmDelete()}
											>
												{t("history.delete")}
											</Button>
										</div>
									</PopoverContent>
								</Popover>
							</div>
						</div>
					);
				})}
			</div>
			<Dialog
				open={renameTarget !== null}
				onOpenChange={(open) => {
					if (!open) setRenameTarget(null);
				}}
			>
				<DialogContent className="max-w-sm">
					<DialogHeader>
						<DialogTitle>{t("history.rename")}</DialogTitle>
					</DialogHeader>
					<Input
						value={renameTitle}
						onChange={(event) => setRenameTitle(event.target.value)}
						{...compositionProps}
						onKeyDown={(event) => {
							if (event.key === "Enter" && !isBlockedByIme(event)) {
								event.preventDefault();
								confirmRename();
							}
						}}
						autoFocus
						aria-label={t("history.renameAria")}
					/>
					<DialogFooter>
						<Button
							type="button"
							variant="ghost"
							onClick={() => setRenameTarget(null)}
						>
							{t("common:cancel")}
						</Button>
						<Button
							type="button"
							disabled={!renameTitle.trim()}
							onClick={confirmRename}
						>
							{t("common:save")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

/**
 * Subscribes on its own so history changes re-render only this list, not the
 * whole AgentPanel. Mounted inside the popover, so it exists only while open.
 */
function SidebarHistorySessions({
	activeTabId,
	submitting,
	separateHistory,
	agentId,
	agentName,
	vaultPath,
	onOpen,
	onDelete,
	status,
	reloadToken,
	onReloadingChange,
}: {
	activeTabId: string;
	submitting: boolean;
	separateHistory: boolean;
	agentId: string | null;
	agentName: string;
	vaultPath: string | null;
	onOpen: (item: ChatSessionHistoryItem) => void;
	onDelete: (item: ChatSessionHistoryItem) => Promise<AcpDeleteSessionResult>;
	/** Why the panel's own list is empty; separate mode reads its own fetch. */
	status?: HistoryStatus;
	/** Bumped by the header button to force a re-read in separate mode. */
	reloadToken: number;
	/** The header button shows the spinner while a read is in flight. */
	onReloadingChange?: (reloading: boolean) => void;
}) {
	const { t, i18n } = useTranslation(["agent", "common"]);
	const [listed, setListed] = useState<AgentSessionRecord[]>([]);
	const [loading, setLoading] = useState(false);
	const [listedStatus, setListedStatus] = useState<HistoryStatus>("idle");
	const historyGenRef = useRef(0);
	// Subscribe to a derived primitive: every stream flush replaces the
	// sessions array (only `lines` change), which used to re-render this list
	// on each flush while the popover is open.
	const sessionStore = useAgentSessionStoreApi();
	const fingerprint = useAgentSessionStore((s) =>
		sessionListFingerprint(
			s.sessions.filter((item) => item.agentId === agentId),
		),
	);
	// Snapshot is safe: any store update that changes what the rows render
	// also changes the fingerprint and re-runs this memo.
	// biome-ignore lint/correctness/useExhaustiveDependencies: fingerprint is the re-read signal; dropping it would freeze the snapshot
	const localSessions = useMemo(
		() => sessionStore.getState().sessions,
		[fingerprint, sessionStore],
	);
	useEffect(() => {
		if (!separateHistory || !agentId || !isTauri()) return;
		let active = true;
		const applyList = (sessions: AcpSessionInfo[]) => {
			if (!active) return [];
			const visible = applyListedHistoryTitles(
				agentId,
				recentHarnessSessions(sessions).filter(
					(s) => !isBackgroundWorkflowHistoryTitle(s.title ?? ""),
				),
			);
			const { sessions: records, hydrationCandidates } = mergeImportedSessions(
				[],
				visible,
				agentId,
				agentName,
				i18n.language,
			);
			setListed(records);
			return hydrationCandidates;
		};
		const hydrate = (candidates: AgentSessionRecord[]) => {
			if (!active) return;
			void hydrateSessionTitles(candidates, {
				generation: ++historyGenRef.current,
				historyGenRef,
				selectedAgentId: agentId,
				vaultPath,
				setSessionHistory: setListed,
			});
		};
		const cached = cachedHarnessHistory(vaultPath, agentId);
		const cachedCandidates = cached ? applyList(cached.sessions) : [];
		setLoading(true);
		onReloadingChange?.(true);
		setListedStatus("loading");
		// An explicit reload must not be answered from the cached list.
		if (reloadToken > 0) invalidateHarnessHistory(agentId);
		void fetchHarnessHistory({ vaultPath, agentId })
			.then((entry) => {
				if (!active) return;
				setListedStatus(entry.supported ? "ready" : "unsupported");
				hydrate(
					entry === cached ? cachedCandidates : applyList(entry.sessions),
				);
			})
			.catch((error) => {
				if (cached) hydrate(cachedCandidates);
				else if (active) {
					setListedStatus("failed");
					notifyError(errorText(error));
				}
			})
			.finally(() => {
				if (!active) return;
				setLoading(false);
				onReloadingChange?.(false);
			});
		return () => {
			active = false;
			historyGenRef.current += 1;
		};
	}, [
		separateHistory,
		agentId,
		agentName,
		vaultPath,
		i18n.language,
		reloadToken,
		onReloadingChange,
	]);
	const historyRevision = useSyncExternalStore(
		subscribeHistoryEdits,
		historyEditSnapshot,
	);
	const metaEntries = useSessionMetaStore((state) => state.entries);
	const mergedSessions = useMemo(
		() =>
			mergeSidebarHistorySessions({
				separateHistory,
				localSessions,
				listed,
				agentId,
			}),
		[separateHistory, localSessions, listed, agentId],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: historyRevision tracks edits outside the panel store
	const listedHistory = useMemo(
		() => applyHistoryEdits(mergedSessions),
		[mergedSessions, historyRevision],
	);
	// An agent that lists nothing still has conversations this device recorded,
	// so those rows fill the gap instead of leaving an empty list.
	const rememberedRows = useMemo(() => {
		if (!agentId) return [];
		const known = new Set(
			listedHistory.flatMap(
				(item) => [item.id, item.providerSessionId].filter(Boolean) as string[],
			),
		);
		return localSessionsForAgent({
			entries: metaEntries,
			agentId,
			vaultPath,
			agentName,
			excludeIds: known,
			locale: i18n.language,
		});
	}, [
		agentId,
		agentName,
		i18n.language,
		listedHistory,
		metaEntries,
		vaultPath,
	]);
	// These rows never came from `session/list`, so nothing has read their
	// transcript yet. Hydrate their titles instead of waiting for a click.
	const [hydratedTitles, setHydratedTitles] = useState<Record<string, string>>(
		{},
	);
	const titleGenRef = useRef(0);
	const rowsRef = useRef(rememberedRows);
	rowsRef.current = rememberedRows;
	const untitledRows = useMemo(
		() =>
			rememberedRows.filter(
				(row) => !row.title.trim() || isSessionIdPrefixTitle(row.title, row.id),
			),
		[rememberedRows],
	);
	const untitledKey = untitledRows.map((row) => row.id).join("\n");
	// biome-ignore lint/correctness/useExhaustiveDependencies: untitledKey is the re-read signal for untitledRows
	useEffect(() => {
		if (!agentId || !isTauri() || untitledRows.length === 0) return;
		void hydrateSessionTitles(untitledRows, {
			generation: ++titleGenRef.current,
			historyGenRef: titleGenRef,
			selectedAgentId: agentId,
			vaultPath,
			setSessionHistory: (update) => {
				const next =
					typeof update === "function" ? update(rowsRef.current) : update;
				const titles: Record<string, string> = {};
				for (const row of next) {
					const title = row.title.trim();
					if (title) titles[row.id] = title;
				}
				setHydratedTitles(titles);
			},
		});
		return () => {
			titleGenRef.current += 1;
		};
	}, [agentId, vaultPath, untitledKey, reloadToken]);
	const sessionHistory = useMemo(() => {
		const remembered = rememberedRows.map((row) => {
			const loaded = hydratedTitles[row.id];
			const usable =
				row.title.trim() && !isSessionIdPrefixTitle(row.title, row.id);
			return loaded && !usable ? { ...row, title: loaded } : row;
		});
		return [...listedHistory, ...remembered];
	}, [hydratedTitles, listedHistory, rememberedRows]);
	// The panel's status covers the rail; separate mode reads its own fetch.
	const emptyStatus = separateHistory ? listedStatus : (status ?? "ready");
	const emptyText =
		emptyStatus === "loading" || loading
			? t("common:loading")
			: emptyStatus === "unsupported"
				? t("history.unsupported")
				: emptyStatus === "failed"
					? t("history.loadFailed")
					: t("history.empty");
	return sessionHistory.length === 0 ? (
		<div className="px-3 py-4 text-muted-foreground text-sm leading-none">
			{emptyText}
		</div>
	) : (
		<HistorySessionList
			sessionHistory={sessionHistory}
			activeTabId={activeTabId}
			submitting={submitting}
			onOpen={onOpen}
			onDelete={onDelete}
		/>
	);
}

/** Sidebar-mode header: new chat + history popover (+ optional actions). */
export function SidebarHistoryTrailing({
	historyOpen,
	separateHistory,
	agentId,
	agentName,
	vaultPath,
	onHistoryOpenChange,
	activeTabId,
	submitting,
	headerActions,
	onNewConversation,
	onOpenSession,
	onDeleteSession,
	onRefreshHistory,
	historyStatus,
}: {
	historyOpen: boolean;
	separateHistory: boolean;
	agentId: string | null;
	agentName: string;
	vaultPath: string | null;
	onHistoryOpenChange: (open: boolean) => void;
	activeTabId: string;
	submitting: boolean;
	headerActions?: ReactNode;
	onNewConversation: () => void;
	onOpenSession: (item: ChatSessionHistoryItem) => void;
	onDeleteSession: (
		item: ChatSessionHistoryItem,
	) => Promise<AcpDeleteSessionResult>;
	/** Re-read the agent's history when the panel owns the list. */
	onRefreshHistory?: () => void;
	/** Why the panel's own list is empty. */
	historyStatus?: HistoryStatus;
}) {
	const { t } = useTranslation("agent");
	// The reload button lives in the popover header, so its state lives here.
	const [reloadToken, setReloadToken] = useState(0);
	const [reloading, setReloading] = useState(false);
	const handleRefresh = () => {
		if (separateHistory) setReloadToken((token) => token + 1);
		else onRefreshHistory?.();
	};

	return (
		<>
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				aria-label={t("tabs.new")}
				title={t("tabs.new")}
				disabled={submitting}
				onClick={onNewConversation}
			>
				<Plus className="size-4" />
			</Button>
			<Popover open={historyOpen} onOpenChange={onHistoryOpenChange}>
				<PopoverTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="h-7 gap-1 px-1.5 font-normal text-muted-foreground text-sm leading-none hover:text-foreground"
						aria-label={t("history.aria")}
						title={t("history.label")}
						disabled={submitting}
					>
						<History className="size-3.5" />
					</Button>
				</PopoverTrigger>
				<PopoverContent
					align="end"
					className="w-80 gap-0 p-0"
					onInteractOutside={(event) => {
						if (isHistoryDeleteConfirm(event.target)) event.preventDefault();
					}}
					onFocusOutside={(event) => {
						if (isHistoryDeleteConfirm(event.target)) event.preventDefault();
					}}
				>
					<PopoverHeader className="border-b px-3 py-2">
						<div className="flex items-start justify-between gap-2">
							<div className="flex min-w-0 flex-col gap-1">
								<PopoverTitle className="font-medium text-sm leading-none">
									{t("history.title")}
								</PopoverTitle>
								<PopoverDescription className="text-muted-foreground text-sm leading-snug">
									{t("history.description")}
								</PopoverDescription>
							</div>
							<button
								type="button"
								aria-label={t("history.refresh")}
								title={t("history.refresh")}
								disabled={!agentId || submitting}
								onClick={handleRefresh}
								className="apple-press flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
							>
								<RefreshCw
									className={cn("size-3.5", reloading && "animate-spin")}
									aria-hidden
								/>
							</button>
						</div>
					</PopoverHeader>
					{historyOpen && (
						<SidebarHistorySessions
							key={`${vaultPath ?? ""}\u0000${agentId ?? ""}`}
							activeTabId={activeTabId}
							submitting={submitting}
							separateHistory={separateHistory}
							agentId={agentId}
							agentName={agentName}
							vaultPath={vaultPath}
							onOpen={onOpenSession}
							onDelete={onDeleteSession}
							status={historyStatus}
							reloadToken={reloadToken}
							onReloadingChange={setReloading}
						/>
					)}
				</PopoverContent>
			</Popover>
			{headerActions}
		</>
	);
}
