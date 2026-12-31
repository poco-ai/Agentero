/**
 * Right-side Swarm Panel (`SwarmSidePane`) modeled after Antigravity's
 * 4-tab Swarm UI:
 * - Calm 1-row header (Title, subtle Live/status indicator, icon-only
 *   Interrupt/Stop when active, Close ×)
 * - Keyboard-accessible 4-tab bar (`Overview | Board N | Members M | Graph`)
 * - Zero horizontal overflow at any pane width
 * - Preserves window-targeted `AgentPermissionDialog` queue tagged `[memberName]`
 */

import { OctagonX, PauseCircle, X } from "lucide-react";
import {
	Activity,
	memo,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AgentPermissionDialog } from "@/components/agent/agent-permission-dialog";
import { SwarmBoardTab } from "@/components/agent/swarm/swarm-board-tab";
import { SwarmGraphTab } from "@/components/agent/swarm/swarm-graph-tab";
import { SwarmMembersTab } from "@/components/agent/swarm/swarm-members-tab";
import { SwarmOverviewTab } from "@/components/agent/swarm/swarm-overview-tab";
import {
	SwarmHiveIcon,
	SwarmStatusDot,
} from "@/components/agent/swarm/swarm-primitives";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { events } from "@/generated/bindings";
import { useSwarmStore } from "@/hooks/use-app-stores";
import type { PermissionRequest } from "@/lib/agent/api";
import { claimInteractiveRequest } from "@/lib/agent/interactive-claims";
import { isPaperReview, reviewProse } from "@/lib/agent/paper-review";
import {
	type SwarmSidePaneTab,
	subscribeSwarmEvents,
	swarmStore,
} from "@/lib/agent/swarm-store";
import {
	isActiveSwarmStatus,
	parseSwarmSessionId,
	stripSwarmControlMarkup,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";
import { cn } from "@/lib/core/utils";
import { errorMessage, notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";

const TAB_ORDER: readonly SwarmSidePaneTab[] = [
	"overview",
	"board",
	"members",
	"graph",
];

export type SwarmSidePaneProps = {
	swarmId: string | null;
	onClose: () => void;
	onOpenSource?: (ref: string) => void;
	/** Set true when hosted inside a Dockview tab that already renders a close button. */
	embedded?: boolean;
	/** Set false when the host panel already renders Swarm permission dialogs. */
	handlePermissions?: boolean;
	className?: string;
};

export const SwarmSidePane = memo(function SwarmSidePane({
	swarmId,
	onClose,
	onOpenSource,
	embedded = false,
	handlePermissions = true,
	className,
}: SwarmSidePaneProps) {
	const { t } = useTranslation(["agent", "common"]);

	const swarm = useSwarmStore((s) =>
		swarmId ? (s.swarms[swarmId] ?? null) : null,
	);
	const tabsId = useId();
	const review = !!swarm && isPaperReview(swarm);
	const sidePaneTab = useSwarmStore((s) => s.sidePaneTab);
	const selectedMemberName = useSwarmStore((s) => s.selectedMemberName);
	const live = useSwarmStore((s) => s.streams);
	const streams = useMemo(() => {
		const visible: typeof live = {};
		if (!swarm) return visible;
		const review = isPaperReview(swarm);
		for (const member of swarm.members) {
			const key = swarmMemberStreamKey(swarm.swarmId, member.name);
			const stream = live[key];
			if (!stream) continue;
			const text = stripSwarmControlMarkup(stream.text);
			visible[key] = { ...stream, text: review ? reviewProse(text) : text };
		}
		return visible;
	}, [swarm, live]);
	const sending = useSwarmStore((s) => s.sending);
	const mutating = useSwarmStore((s) => s.mutating);

	const [permissionQueue, setPermissionQueue] = useState<PermissionRequest[]>(
		[],
	);

	// Subscribe to shared Swarm events while pane is mounted (reference-counted).
	useEffect(() => subscribeSwarmEvents(), []);

	// Fetch snapshot if this swarmId is not yet in store.
	useEffect(() => {
		if (!swarmId || swarm || !isTauri()) return;
		void swarmStore
			.getState()
			.refreshSwarm(swarmId)
			.then((loaded) => {
				if (!loaded) {
					notifyError(t("swarm.errors.loadFailed"));
				}
			});
	}, [swarm, swarmId, t]);

	// Window-targeted permission request queue for standalone SwarmSidePane usage.
	useEffect(() => {
		if (!isTauri() || !handlePermissions) return;
		return listenWindowEventSafe(events.agentPermissionRequest, (payload) => {
			const parsed = parseSwarmSessionId(payload.sessionId);
			if (!parsed || (swarmId && parsed.swarmId !== swarmId)) return;
			if (!claimInteractiveRequest(payload.requestId)) return;
			const tagged: PermissionRequest = {
				...payload,
				title: `[${parsed.memberName}] ${payload.title}`,
			};
			setPermissionQueue((prev) => [...prev, tagged]);
		});
	}, [handlePermissions, swarmId]);

	const activeMembersCount = useMemo(() => {
		if (!swarm) return 0;
		const active = swarm.members.filter(
			(m) => m.isCoordinator || m.status !== "stopped",
		).length;
		return active > 0 ? active : swarm.members.length;
	}, [swarm]);

	const handleSelectTab = useCallback(
		(tab: SwarmSidePaneTab) => {
			if (tab === sidePaneTab && tab === "members") {
				swarmStore.getState().selectMember(null);
				return;
			}
			swarmStore.getState().setSidePaneTab(tab);
		},
		[sidePaneTab],
	);

	const handleNavigateToMember = useCallback((memberName: string) => {
		swarmStore.getState().selectMember(memberName);
		swarmStore.getState().setSidePaneTab("members");
	}, []);

	const handleViewAllMembers = useCallback(() => {
		swarmStore.getState().selectMember(null);
		swarmStore.getState().setSidePaneTab("members");
	}, []);

	const handleToggleMember = useCallback((memberName: string | null) => {
		swarmStore.getState().selectMember(memberName);
	}, []);

	const handleSend = useCallback(
		async (content: string, target: string) => {
			if (!swarm) return;
			try {
				await swarmStore.getState().sendMessage(swarm.swarmId, content, target);
			} catch (err) {
				notifyError(t("swarm.errors.sendFailed"), {
					description: errorMessage(err),
				});
				throw err;
			}
		},
		[swarm, t],
	);

	const handleKillMember = useCallback(
		async (memberName: string) => {
			if (!swarm) return;
			try {
				await swarmStore.getState().killMember(swarm.swarmId, memberName);
			} catch (err) {
				notifyError(t("swarm.errors.killFailed"), {
					description: errorMessage(err),
				});
			}
		},
		[swarm, t],
	);

	const handleInterrupt = useCallback(async () => {
		if (!swarm) return;
		try {
			await swarmStore.getState().interruptSwarm(swarm.swarmId);
		} catch (err) {
			notifyError(t("swarm.errors.interruptFailed"), {
				description: errorMessage(err),
			});
		}
	}, [swarm, t]);

	const handleStop = useCallback(async () => {
		if (!swarm) return;
		try {
			await swarmStore.getState().stopSwarm(swarm.swarmId);
		} catch (err) {
			notifyError(t("swarm.errors.stopFailed"), {
				description: errorMessage(err),
			});
		}
	}, [swarm, t]);

	const handleTabKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
			if (
				e.defaultPrevented ||
				e.altKey ||
				e.metaKey ||
				e.ctrlKey ||
				e.shiftKey
			)
				return;
			let nextIndex: number | null = null;
			if (e.key === "ArrowRight") {
				nextIndex = (currentIndex + 1) % TAB_ORDER.length;
			} else if (e.key === "ArrowLeft") {
				nextIndex = (currentIndex - 1 + TAB_ORDER.length) % TAB_ORDER.length;
			} else if (e.key === "Home") {
				nextIndex = 0;
			} else if (e.key === "End") {
				nextIndex = TAB_ORDER.length - 1;
			}
			if (nextIndex !== null) {
				e.preventDefault();
				e.stopPropagation();
				e.currentTarget.parentElement
					?.querySelectorAll<HTMLButtonElement>("[role=tab]")
					[nextIndex]?.focus();
				swarmStore.getState().setSidePaneTab(TAB_ORDER[nextIndex]);
			}
		},
		[],
	);

	const isLiveSwarm = swarm ? isActiveSwarmStatus(swarm.status) : false;

	return (
		<TooltipProvider delayDuration={300}>
			<aside
				aria-label={swarm?.title || t("swarm.title")}
				data-swarm-side-pane
				className={cn(
					"flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-sidebar text-foreground",
					className,
				)}
			>
				{/* Calm 1-Row Header */}
				<header className="apple-glass-bar flex h-11 shrink-0 min-w-0 items-center justify-between gap-2 px-3.5">
					<h2
						title={swarm?.title || swarm?.goal || t("swarm.title")}
						className="min-w-0 flex-1 truncate text-sm font-semibold tracking-[-0.012em] text-foreground"
					>
						{swarm?.title || t("swarm.title")}
					</h2>

					<div className="flex shrink-0 items-center gap-1">
						{swarm ? (
							<span className="inline-flex shrink-0 items-center gap-1.5 px-1.5 text-caption font-medium text-muted-foreground">
								<SwarmStatusDot status={swarm.status} />
								<span className="whitespace-nowrap">
									{swarm.status === "running"
										? t("swarm.live")
										: swarm.status === "waiting" && review
											? t("paperReview.yourTurn")
											: t(`swarm.status.${swarm.status}`)}
								</span>
							</span>
						) : null}

						{swarm?.status === "running" ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										variant="ghost"
										size="icon-sm"
										type="button"
										disabled={mutating}
										aria-label={t("swarm.header.interrupt")}
										onClick={() => void handleInterrupt()}
										className="apple-press flex size-7 shrink-0 items-center justify-center rounded-lg text-warning outline-none transition-colors hover:bg-warning/12 focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
									>
										<PauseCircle className="size-3.5" aria-hidden />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom" className="text-xs">
									{t("swarm.header.interrupt")}
								</TooltipContent>
							</Tooltip>
						) : null}

						{swarm && isLiveSwarm && (
							<AlertDialog>
								<Tooltip>
									<TooltipTrigger asChild>
										<AlertDialogTrigger asChild>
											<Button
												variant="ghost"
												size="icon-sm"
												disabled={mutating}
												aria-label={t("swarm.header.stop")}
												className="text-muted-foreground hover:text-destructive"
											>
												<OctagonX aria-hidden />
											</Button>
										</AlertDialogTrigger>
									</TooltipTrigger>
									<TooltipContent side="bottom">
										{t("swarm.header.stop")}
									</TooltipContent>
								</Tooltip>
								<AlertDialogContent size="sm">
									<AlertDialogHeader>
										<AlertDialogTitle>
											{t("swarm.header.stop")}
										</AlertDialogTitle>
										<AlertDialogDescription>
											{t(
												review
													? "paperReview.stopHint"
													: "swarm.header.stopHint",
											)}
										</AlertDialogDescription>
									</AlertDialogHeader>
									<AlertDialogFooter>
										<AlertDialogCancel>{t("common:cancel")}</AlertDialogCancel>
										<AlertDialogAction
											variant="destructive"
											onClick={() => void handleStop()}
										>
											{t("swarm.header.stop")}
										</AlertDialogAction>
									</AlertDialogFooter>
								</AlertDialogContent>
							</AlertDialog>
						)}

						{!embedded ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										variant="ghost"
										size="icon-sm"
										type="button"
										aria-label={t("swarm.close")}
										onClick={onClose}
										className="apple-press flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
									>
										<X className="size-3.5" aria-hidden />
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom" className="text-xs">
									{t("swarm.close")}
								</TooltipContent>
							</Tooltip>
						) : null}
					</div>
				</header>

				{/* The four views share a single active tabpanel. */}
				<div
					role="tablist"
					aria-label={t("swarm.title")}
					className="flex shrink-0 min-w-0 items-center gap-1 overflow-x-auto border-b px-2 py-1"
				>
					{TAB_ORDER.map((tab, index) => {
						const active = sidePaneTab === tab;
						const count =
							tab === "board"
								? (swarm?.posts.length ?? 0)
								: tab === "members"
									? activeMembersCount
									: null;
						return (
							<Button
								variant="ghost"
								size="xs"
								key={tab}
								type="button"
								role="tab"
								id={`${tabsId}-${tab}`}
								aria-controls={`${tabsId}-body`}
								aria-selected={active}
								tabIndex={active ? 0 : -1}
								onClick={() => handleSelectTab(tab)}
								onKeyDown={(e) => handleTabKeyDown(e, index)}
								className={cn(
									"gap-1",
									active
										? "bg-background text-foreground shadow-xs"
										: "text-muted-foreground",
								)}
							>
								<span>
									{tab === "overview" && review
										? t("paperReview.ledger")
										: t(`swarm.tabs.${tab}`)}
								</span>
								{count !== null ? (
									<span className="text-caption tabular-nums text-muted-foreground/80">
										{count}
									</span>
								) : null}
							</Button>
						);
					})}
				</div>

				{/* Tab Body */}
				<div
					role="tabpanel"
					id={`${tabsId}-body`}
					aria-labelledby={`${tabsId}-${sidePaneTab}`}
					className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
				>
					{!swarm ? (
						<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-xs text-muted-foreground">
							<SwarmHiveIcon className="size-6 opacity-45" />
							<span>{t("swarm.overview.planning")}</span>
						</div>
					) : null}
					{swarm && (review || sidePaneTab === "overview") && (
						<Activity mode={sidePaneTab === "overview" ? "visible" : "hidden"}>
							<SwarmOverviewTab
								key={swarm.swarmId}
								swarm={swarm}
								streams={streams}
								onSelectMember={handleNavigateToMember}
								onViewAllMembers={handleViewAllMembers}
							/>
						</Activity>
					)}
					{!swarm || sidePaneTab === "overview" ? null : sidePaneTab ===
						"board" ? (
						<SwarmBoardTab
							swarm={swarm}
							sending={sending}
							onSelectMember={handleNavigateToMember}
							onSend={handleSend}
							onOpenSource={onOpenSource}
						/>
					) : sidePaneTab === "members" ? (
						<SwarmMembersTab
							swarm={swarm}
							streams={streams}
							selectedMemberName={selectedMemberName}
							mutating={mutating}
							onSelectMember={handleToggleMember}
							onKillMember={handleKillMember}
							onOpenSource={onOpenSource}
						/>
					) : (
						<SwarmGraphTab
							swarm={swarm}
							onSelectMember={handleNavigateToMember}
							onOpenSource={onOpenSource}
						/>
					)}
				</div>

				{handlePermissions ? (
					<AgentPermissionDialog
						permissionRequest={permissionQueue[0] ?? null}
						onDismiss={() => setPermissionQueue((prev) => prev.slice(1))}
					/>
				) : null}
			</aside>
		</TooltipProvider>
	);
});
