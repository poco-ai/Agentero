import {
	CircleAlert,
	CircleDot,
	CircleSlash,
	History,
	Pencil,
	Plus,
	RefreshCw,
	Search,
	ShieldQuestion,
	Trash2,
	X,
} from "lucide-react";
import {
	type KeyboardEvent,
	memo,
	type ReactNode,
	type RefObject,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
	currentHistorySession,
	type HistoryStatus,
	hydrateSessionTitles,
	mergeImportedSessions,
	renameHistorySessionTitle,
} from "@/components/agent/hooks/use-agent-history";
import {
	SessionDeleteDialog,
	SessionRenameDialog,
} from "@/components/agent/session-dialogs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription } from "@/components/ui/empty";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "@/components/ui/input-group";
import { Item, ItemActions, ItemGroup } from "@/components/ui/item";
import {
	Popover,
	PopoverContent,
	PopoverHeader,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import {
	useAgentSessionStore,
	useAgentSessionStoreApi,
} from "@/hooks/use-agent-scope";
import { useSessionMetaStore } from "@/hooks/use-app-stores";
import { useImeGuard } from "@/hooks/use-ime-guard";
import { formatLocaleTimestamp } from "@/i18n";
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
import { isImeKeyboardEvent } from "@/lib/platform/ime";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";

function isHistoryDialog(target: EventTarget | null): boolean {
	return (
		target instanceof Element &&
		Boolean(
			target.closest("[data-history-delete-confirm], [data-history-rename]"),
		)
	);
}

const ACTIVITY = ["pending", "running", "failed"] as const;
export type SessionActivity = (typeof ACTIVITY)[number];
export type HistoryFilter = SessionActivity | "all";

export function sessionActivity(
	status: AgentSessionRecord["status"] | null,
	needsApproval: boolean,
	queueFailed = false,
): SessionActivity | null {
	if (needsApproval) return "pending";
	if (queueFailed) return "failed";
	return status === "running" || status === "failed" ? status : null;
}

const MARKERS = {
	pending: [ShieldQuestion, "text-warning-ink"],
	running: [Spinner, "text-brand motion-reduce:animate-none"],
	failed: [CircleAlert, "text-destructive"],
	completed: [CircleDot, "text-success"],
	cancelled: [CircleSlash, "text-muted-foreground"],
} as const;

export function HistoryMarker({ status }: { status: keyof typeof MARKERS }) {
	const { t } = useTranslation("agent");
	const [Icon, color] = MARKERS[status];
	const label =
		status === "completed"
			? t("relatedSessions.unread")
			: t(`history.status.${status}`);
	return (
		<span
			title={label}
			className="inline-flex shrink-0 items-center justify-center"
		>
			<Icon role="img" aria-label={label} className={cn("size-3.5", color)} />
		</span>
	);
}

/** Both history surfaces use the same local search and activity filters. */
export function HistorySearch({
	inputRef,
	query,
	onQuery,
	filter,
	onFilter,
	rows,
	archiveCount = 0,
}: {
	inputRef: RefObject<HTMLInputElement | null>;
	query: string;
	onQuery: (query: string) => void;
	filter: HistoryFilter;
	onFilter: (filter: HistoryFilter) => void;
	rows: readonly { status: SessionActivity | null }[];
	archiveCount?: number;
}) {
	const { t } = useTranslation("agent");
	const { isBlockedByIme, compositionProps } = useImeGuard();
	const counts: Record<HistoryFilter, number> = {
		all: rows.length + archiveCount,
		pending: 0,
		running: 0,
		failed: 0,
	};
	for (const row of rows) if (row.status) counts[row.status] += 1;
	const visible = ACTIVITY.filter(
		(status) => counts[status] || filter === status,
	);
	const reset = () => {
		onQuery("");
		inputRef.current?.focus();
	};
	return (
		<>
			<InputGroup className="h-7.5 border-border/70 bg-background/60">
				<InputGroupAddon>
					<Search className="size-3.5" aria-hidden />
				</InputGroupAddon>
				<InputGroupInput
					ref={inputRef}
					data-history-search=""
					data-filtered={query || filter !== "all" ? "" : undefined}
					placeholder={t("sidebar.searchPlaceholder")}
					aria-label={t("sidebar.searchSessions")}
					value={query}
					onChange={(e) => onQuery(e.target.value)}
					{...compositionProps}
					onKeyDown={(e) => {
						if (isBlockedByIme(e)) return;
						if (e.key === "Escape" && (query || filter !== "all")) {
							e.preventDefault();
							e.stopPropagation();
							if (query) reset();
							else onFilter("all");
						} else if (
							e.key === "ArrowDown" ||
							(e.key === "Enter" && (query.trim() || filter !== "all"))
						) {
							const first = e.currentTarget
								.closest("[data-history-surface]")
								?.querySelector<HTMLButtonElement>(
									"[data-history-open]:enabled:not([inert] *)",
								);
							if (!first) return;
							e.preventDefault();
							if (e.key === "Enter") first.click();
							else first.focus();
						}
					}}
					className="h-full text-sm"
				/>
				{query && (
					<InputGroupAddon align="inline-end" className="gap-0.5">
						{!visible.length && (
							<span className="text-xs tabular-nums">{counts.all}</span>
						)}
						<InputGroupButton
							size="icon-xs"
							aria-label={t("history.clearSearch")}
							onClick={reset}
						>
							<X className="size-3.5" />
						</InputGroupButton>
					</InputGroupAddon>
				)}
			</InputGroup>
			{visible.length > 0 && (
				<fieldset
					aria-label={t("history.filterByStatus")}
					className="@container/history mt-1.5 flex min-w-0 flex-wrap gap-0.5"
				>
					{(["all", ...visible] as const).map((status) => {
						const label =
							status === "all"
								? t("history.all")
								: t(`history.status.${status}`);
						return (
							<Button
								type="button"
								key={status}
								size="xs"
								variant="ghost"
								aria-label={`${label} ${counts[status]}`}
								aria-pressed={filter === status}
								title={label}
								className="gap-1 rounded-md px-1.5 text-xs font-normal tabular-nums text-muted-foreground aria-pressed:bg-foreground/[0.07] aria-pressed:font-medium aria-pressed:text-foreground"
								onClick={() => onFilter(status === filter ? "all" : status)}
							>
								{status === "all" ? (
									<span>{label}</span>
								) : (
									<>
										<HistoryMarker status={status} />
										<span
											className={cn(
												"hidden",
												visible.length === 1 && "@[192px]/history:inline",
												visible.length === 2 &&
													(visible.includes("pending")
														? "@[308px]/history:inline"
														: "@[244px]/history:inline"),
												visible.length === 3 && "@[380px]/history:inline",
											)}
										>
											{label}
										</span>
									</>
								)}
								<span>{counts[status]}</span>
							</Button>
						);
					})}
				</fieldset>
			)}
		</>
	);
}

/** Arrow keys move focus without opening or changing the current session. */
export function navigateHistoryRows(event: KeyboardEvent<HTMLButtonElement>) {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	const surface = event.currentTarget.closest("[data-history-surface]");
	if (!surface) return;
	const rows = Array.from(
		surface.querySelectorAll<HTMLButtonElement>("[data-history-open]:enabled"),
	).filter((row) => !row.closest("[inert]"));
	const next =
		rows.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1);
	event.preventDefault();
	if (next < 0)
		surface.querySelector<HTMLInputElement>("[data-history-search]")?.focus();
	else rows[next]?.focus();
}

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
function sessionListFingerprint(sessions: AgentSessionRecord[]): string {
	return sessions
		.map(
			(item) =>
				`${item.id}\t${item.providerSessionId ?? ""}\t${item.title}\t${item.status}\t${item.queuedPrompts?.length ?? 0}\t${item.queuedPrompts?.[0]?.delivery ?? ""}\t${item.startedAt}\t${item.updatedAt ?? ""}\t${firstUserLineText(item)}`,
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
	sessionHistory: AgentSessionRecord[];
	activeTabId: string;
	submitting: boolean;
	onOpen: (item: ChatSessionHistoryItem) => void;
	onDelete: (item: ChatSessionHistoryItem) => Promise<AcpDeleteSessionResult>;
}) {
	const { t, i18n } = useTranslation(["agent", "common"]);
	const sessionStore = useAgentSessionStoreApi();
	const permissionId = useAgentSessionStore(
		(s) => s.permissionRequest?.sessionId,
	);
	const searchRef = useRef<HTMLInputElement>(null);
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<HistoryFilter>("all");
	const [dialog, setDialog] = useState<{
		action: "rename" | "delete";
		item: ChatSessionHistoryItem;
		trigger: HTMLElement;
		title: string;
	} | null>(null);

	// Rename-dialog keystrokes re-render this component; don't relabel every row.
	const untitled = t("history.untitled");
	const rows = useMemo(
		() =>
			sessionHistory.map((item) => {
				const queueFailed = item.queuedPrompts?.[0]?.delivery === "failed";
				const status = sessionActivity(
					item.status,
					permissionId === item.id,
					queueFailed,
				);
				const label = historyRowLabel(item, untitled);
				const date = item.updatedAt || item.startedAt;
				const timestamp =
					/^\d{4}-\d\d-\d\dT/.test(date) && Number.isFinite(Date.parse(date))
						? formatLocaleTimestamp(date, i18n.language)
						: item.startedAt;
				return { item, status, label, timestamp, queueFailed };
			}),
		[sessionHistory, untitled, permissionId, i18n.language],
	);
	const normalized = query.trim().toLowerCase();
	const matches = normalized
		? rows.filter(({ label }) => label.toLowerCase().includes(normalized))
		: rows;
	const visible =
		filter === "all" ? matches : matches.filter((row) => row.status === filter);
	if (sessionHistory.length === 0) {
		return (
			<p className="px-3 py-4 text-muted-foreground text-sm leading-none">
				{t("history.empty")}
			</p>
		);
	}

	return (
		<>
			<div className="shrink-0 px-2 pb-1">
				<HistorySearch
					inputRef={searchRef}
					query={query}
					onQuery={setQuery}
					filter={filter}
					onFilter={setFilter}
					rows={matches}
				/>
			</div>
			<div className="agentero-scroll min-h-0 max-h-80 overflow-y-auto overscroll-contain p-1.5">
				{visible.length === 0 && (
					<Empty className="gap-1 p-3">
						<EmptyDescription>{t("sidebar.noSearchResults")}</EmptyDescription>
						<Button
							size="sm"
							variant="ghost"
							onClick={() => {
								setQuery("");
								setFilter("all");
								searchRef.current?.focus();
							}}
						>
							{t("history.clearFilters")}
						</Button>
					</Empty>
				)}
				<ItemGroup className="gap-0.5 has-data-[size=xs]:gap-0.5">
					{visible.map(({ item, label, status, timestamp, queueFailed }) => {
						const isActive = item.id === activeTabId;
						return (
							<Item
								key={item.id}
								role="listitem"
								size="xs"
								className={cn(
									"group min-w-0 flex-nowrap gap-1 py-0 pr-1 pl-2 transition-colors duration-(--motion-duration-micro)",
									isActive
										? "bg-(--selected-tint-bg) font-medium text-(--selected-tint-ink)"
										: "focus-within:bg-(--selected-tint-bg) hover:bg-(--selected-tint-bg)",
								)}
							>
								<Button
									type="button"
									variant="ghost"
									data-history-open=""
									aria-current={isActive ? "true" : undefined}
									title={label}
									disabled={submitting}
									className="h-auto min-w-0 flex-1 flex-col items-start gap-0.5 rounded-md border-none px-0 py-1.5 text-left font-normal hover:bg-transparent aria-[current=true]:font-medium dark:hover:bg-transparent"
									onClick={() => onOpen(item)}
									onKeyDown={navigateHistoryRows}
								>
									<span className="flex w-full items-center gap-1.5">
										{status ? (
											<HistoryMarker status={status} />
										) : item.status === "cancelled" ? (
											<HistoryMarker status="cancelled" />
										) : null}
										<span className="min-w-0 truncate text-sm">{label}</span>
									</span>
									{timestamp || item.queuedPrompts?.length ? (
										<span className="flex max-w-full items-center gap-1.5 text-xs font-normal tabular-nums text-muted-foreground">
											{item.queuedPrompts?.length ? (
												<Badge
													shape="chip"
													variant={queueFailed ? "destructive" : "secondary"}
												>
													{t(
														queueFailed
															? "composer.queuePaused"
															: "composer.queueLabel",
													)}{" "}
													{item.queuedPrompts.length}
												</Badge>
											) : null}
											<span className="truncate">{timestamp}</span>
										</span>
									) : null}
								</Button>
								<ItemActions className="shrink-0 gap-0 text-muted-foreground opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
									<Button
										type="button"
										variant="ghost"
										size="icon-xs"
										aria-label={t("history.rename")}
										title={t("history.rename")}
										disabled={submitting}
										onClick={(event) =>
											setDialog({
												action: "rename",
												item,
												title: label,
												trigger: event.currentTarget,
											})
										}
									>
										<Pencil aria-hidden />
									</Button>
									<Button
										type="button"
										variant="ghost"
										size="icon-xs"
										className="hover:bg-destructive/10 hover:text-destructive"
										aria-label={t("history.delete")}
										title={t("history.delete")}
										disabled={submitting}
										onClick={(event) =>
											setDialog({
												action: "delete",
												item,
												title: label,
												trigger: event.currentTarget,
											})
										}
									>
										<Trash2 aria-hidden />
									</Button>
								</ItemActions>
							</Item>
						);
					})}
				</ItemGroup>
			</div>
			{dialog?.action === "rename" && (
				<SessionRenameDialog
					title={dialog.title}
					returnFocus={dialog.trigger}
					onClose={() => setDialog(null)}
					onRename={(title) =>
						renameHistorySessionTitle(
							currentHistorySession(sessionStore, dialog.item),
							title,
							sessionStore,
						)
					}
				/>
			)}
			{dialog?.action === "delete" && (
				<SessionDeleteDialog
					sessionId={dialog.item.id}
					title={dialog.title}
					returnFocus={dialog.trigger}
					onClose={() => setDialog(null)}
					onDelete={() =>
						onDelete(currentHistorySession(sessionStore, dialog.item))
					}
				/>
			)}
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
export const SidebarHistoryTrailing = memo(function SidebarHistoryTrailing({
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
					data-history-surface=""
					collisionPadding={8}
					className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] gap-0 p-0"
					onOpenAutoFocus={(event) => {
						const target = event.currentTarget;
						const input =
							target instanceof HTMLElement
								? target.querySelector<HTMLInputElement>(
										"[data-history-search]",
									)
								: null;
						if (!input) return;
						event.preventDefault();
						input.focus();
					}}
					onEscapeKeyDown={(event) => {
						if (
							isImeKeyboardEvent(event) ||
							(event.target instanceof Element &&
								event.target.matches("[data-history-search][data-filtered]"))
						)
							event.preventDefault();
					}}
					onInteractOutside={(event) => {
						if (isHistoryDialog(event.target)) event.preventDefault();
					}}
					onFocusOutside={(event) => {
						if (isHistoryDialog(event.target)) event.preventDefault();
					}}
				>
					<PopoverHeader className="flex-row items-center justify-between gap-2 px-3 py-2">
						<PopoverTitle className="min-w-0 truncate text-sm font-medium">
							{t("history.title")}
							{agentName && (
								<span className="ml-2 text-xs font-normal text-muted-foreground">
									{agentName}
								</span>
							)}
						</PopoverTitle>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("history.refresh")}
							title={t("history.refresh")}
							disabled={
								!agentId ||
								submitting ||
								reloading ||
								historyStatus === "loading"
							}
							onClick={handleRefresh}
							className="text-muted-foreground"
						>
							{reloading || historyStatus === "loading" ? (
								<Spinner className="size-3.5 motion-reduce:animate-none" />
							) : (
								<RefreshCw className="size-3.5" aria-hidden />
							)}
						</Button>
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
});
