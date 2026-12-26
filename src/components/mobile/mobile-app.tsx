import { ChevronLeft, QrCode, RefreshCw, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAndroidBackSync } from "@/components/mobile/hooks/use-android-back-sync";
import { useBridgeStatus } from "@/components/mobile/hooks/use-bridge-status";
import { useMobileAgents } from "@/components/mobile/hooks/use-mobile-agents";
import { useMobilePapers } from "@/components/mobile/hooks/use-mobile-papers";
import { usePairOfferLinks } from "@/components/mobile/hooks/use-pair-offer-links";
import { emptyLibraryFilters } from "@/components/mobile/library-filters";
import {
	type MobileAgentHandle,
	MobileAgentPage,
} from "@/components/mobile/mobile-agent-page";
import { EdgeSwipeBack, MobileTabs } from "@/components/mobile/mobile-gestures";
import { MobileHeader, MobileSearch } from "@/components/mobile/mobile-header";
import {
	MobileAgentToolbar,
	MobileReaderModeToggle,
} from "@/components/mobile/mobile-header-actions";
import { MobileLibraryPage } from "@/components/mobile/mobile-library-page";
import {
	MobileBrand,
	MobileNav,
	type MobileTab,
} from "@/components/mobile/mobile-nav";
import { MobilePairing } from "@/components/mobile/mobile-pairing";
import { MobileReaderPage } from "@/components/mobile/mobile-reader-page";
import { MobileSidebar } from "@/components/mobile/mobile-sidebar";
import type { MobileReaderMode } from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import type { PaperMetadata } from "@/lib/paper/types";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { OVERLAY_PRIORITY } from "@/lib/shell/overlay-stack";
import type { AgentDraft } from "./agent-draft";
import { clearMobileAgentStorage } from "./agent-storage";
import { MobileInbox } from "./mobile-inbox";
import { clearOfflineLibrary } from "./offline-library";

export default function MobileApp() {
	useAndroidBackSync();
	const nativeSafeArea = isTauri() && /Android/.test(navigator.userAgent);
	return (
		<div
			className="mobile-shell h-dvh bg-background pr-(--mobile-safe-right) pl-(--mobile-safe-left)"
			data-native-safe-area={nativeSafeArea ? "" : undefined}
		>
			<MobileConnection />
		</div>
	);
}

function MobileConnection() {
	const bridge = useBridgeStatus();
	const [share, setShare] = useState<string | null>(null);
	const { t } = useTranslation("mobile");
	usePairOfferLinks(bridge.requestPairing, setShare);
	const clearShare = useCallback(() => setShare(null), []);
	const { status } = bridge;
	const scope = JSON.stringify([
		status.serverId,
		status.vaultId ?? status.vaultName,
	]);
	const clearDevice = useCallback(
		(preserveDrafts = false) => {
			clearMobileAgentStorage(scope, preserveDrafts);
			void clearOfflineLibrary(scope, preserveDrafts).catch(() =>
				notifyError(t("settings.cleanupFailed")),
			);
		},
		[scope, t],
	);
	useEffect(() => {
		if (status.lastError === "device_revoked") clearDevice();
	}, [clearDevice, status.lastError]);
	if (bridge.initializing)
		return (
			<div className="grid h-full place-items-center" role="status">
				<MobileBrand />
			</div>
		);
	if (!status.paired || bridge.pairing)
		return <MobilePairing bridge={bridge} />;
	return (
		<MobileAppContent
			key={scope}
			scope={scope}
			bridge={bridge}
			share={share}
			onForget={() => clearDevice(true)}
			clearShare={clearShare}
		/>
	);
}

function MobileAppContent({
	bridge,
	scope,
	share,
	onForget,
	clearShare,
}: {
	share: string | null;
	onForget: () => void;
	clearShare: () => void;
	bridge: ReturnType<typeof useBridgeStatus>;
	scope: string;
}) {
	const [busy, setBusy] = useState(false);
	const [pending, setPending] = useState(0);
	const [draftRequest, setDraftRequest] = useState<AgentDraft | null>(null);
	const consume = useCallback(() => setDraftRequest(null), []);
	const { t } = useTranslation("mobile");
	const [tab, setTab] = useState<MobileTab>("library");
	const [libraryQuery, setLibraryQuery] = useState("");
	const [libraryFilters, setLibraryFilters] = useState(emptyLibraryFilters);
	const [sidebarOpen, setSidebarOpen] = useState(false);
	const [selectedPaper, setSelectedPaper] = useState<PaperMetadata | null>(
		null,
	);
	const [readerMode, setReaderMode] = useState<MobileReaderMode>("pdf");
	const [agentSessionId, setAgentSessionId] = useState<string | null>(null);
	const [historyOpen, setHistoryOpen] = useState(false);

	const { status, paused, resuming } = bridge;
	const resume = () =>
		void bridge.resume().catch(() => notifyError(t("errors.connect")));
	const paired = status.paired;
	const connected = status.connected;
	const {
		papers,
		loading: papersLoading,
		libraryState,
	} = useMobilePapers({
		paired,
		connected,
		scope,
		libraryVisible: tab === "library" && !selectedPaper,
	});
	const {
		agents,
		loading: agentsLoading,
		failed: agentsFailed,
		reload: reloadAgents,
		selectedAgentId,
		selectAgent,
	} = useMobileAgents({
		paired,
		connected,
		scope,
		agentVisible: tab === "agent" && status.canAgent !== false,
	});

	const closeReader = useCallback(() => {
		setSelectedPaper(null);
		setReaderMode("pdf");
	}, []);

	const handleSelectAgent = useCallback(
		(agentId: string) => {
			if (busy || agentId === selectedAgentId) return;
			selectAgent(agentId);
			setAgentSessionId(null);
		},
		[busy, selectedAgentId, selectAgent],
	);

	const mainRef = useRef<HTMLElement>(null);
	const agentRef = useRef<MobileAgentHandle>(null);
	const [agentTitle, setAgentTitle] = useState("");
	const [inboxOpen, setInboxOpen] = useState(false);
	const [wide, setWide] = useState(false);
	useEffect(() => {
		const main = mainRef.current;
		if (!main) return;
		let frame = 0;
		const observer = new ResizeObserver(([entry]) => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() =>
				setWide(entry.contentRect.width >= 860),
			);
		});
		observer.observe(main);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
		};
	}, []);

	const inReader = tab === "library" && selectedPaper !== null;
	useOverlayRegistration(
		"mobile-library-search",
		tab === "library" && !inReader && Boolean(libraryQuery),
		() => setLibraryQuery(""),
		{ priority: OVERLAY_PRIORITY.rootState },
	);
	useOverlayRegistration(
		"mobile-tab-agent",
		tab === "agent",
		() => setTab("library"),
		{ priority: OVERLAY_PRIORITY.tab },
	);
	useOverlayRegistration("mobile-reader", inReader, closeReader, {
		priority: OVERLAY_PRIORITY.page,
	});
	const canWrite = status.canWrite !== false;
	const canAgent = status.canAgent !== false;
	const showMenu = () => setSidebarOpen(true);
	const changeTab = (next: MobileTab) => {
		if (next === "library") closeReader();
		setTab(next);
	};
	const connectionNotice = !connected ? (
		<button
			type="button"
			className="flex min-h-11 shrink-0 items-center justify-center gap-2 bg-muted px-3 text-sm"
			disabled={resuming}
			onClick={resume}
		>
			<RefreshCw
				className={resuming ? "size-4 motion-safe:animate-spin" : "size-4"}
			/>
			{t(
				resuming
					? "settings.reconnecting"
					: paused
						? "settings.pausing"
						: "mobileShell.reconnect",
			)}
		</button>
	) : !canWrite && tab === "library" ? (
		<p role="status" className="bg-muted px-2 py-1 text-center text-sm">
			{t("mobileShell.readOnly")}
		</p>
	) : null;
	const library = (
		<MobileLibraryPage
			canWrite={canWrite}
			scope={scope}
			connected={connected}
			libraryState={libraryState}
			papers={papers}
			loading={papersLoading}
			selected={selectedPaper}
			onSelect={(paper) => {
				setReaderMode("pdf");
				setSelectedPaper(paper);
				setTab("library");
			}}
			onCollect={() => setInboxOpen(true)}
			query={libraryQuery}
			filters={libraryFilters}
			onFiltersChange={setLibraryFilters}
		/>
	);
	const agent = canAgent ? (
		<MobileAgentPage
			ref={agentRef}
			key={selectedAgentId}
			selectedAgentId={selectedAgentId}
			agentsLoading={agentsLoading}
			agentsFailed={agentsFailed}
			reloadAgents={reloadAgents}
			sessionId={agentSessionId}
			onSessionId={setAgentSessionId}
			onTitleChange={setAgentTitle}
			historyOpen={historyOpen}
			onHistoryOpenChange={setHistoryOpen}
			connected={connected}
			active={tab === "agent"}
			scope={scope}
			draftRequest={draftRequest}
			onDraftConsumed={consume}
			onPendingChange={setPending}
			onBusyChange={setBusy}
		/>
	) : (
		<div className="flex h-full overflow-y-auto p-6">
			<div className="m-auto flex max-w-sm flex-col items-center gap-3 text-center">
				<ShieldAlert aria-hidden className="size-9 text-muted-foreground" />
				<h2 className="font-semibold text-xl tracking-tight">
					{t("settings.noAgent")}
				</h2>
				<p className="text-pretty text-muted-foreground">
					{t("mobileShell.agentDenied")}
				</p>
				<Button
					className="mt-2 min-h-11 rounded-xl px-5 text-base"
					onClick={() => bridge.requestPairing(null)}
				>
					<QrCode />
					{t("mobileShell.pairAgain")}
				</Button>
			</div>
		</div>
	);

	return (
		<div className="flex h-full min-h-0 flex-col overflow-hidden pb-(--mobile-safe-bottom) text-foreground md:flex-row md:pt-(--mobile-safe-top)">
			<main
				ref={mainRef}
				className="relative flex min-h-0 min-w-0 flex-1 flex-col"
			>
				<MobileHeader
					inert={inReader}
					title={
						tab === "agent" && agentTitle && canAgent
							? agentTitle
							: t(`tabs.${tab}`)
					}
					onMenu={showMenu}
					trailing={
						tab === "library" ? (
							<MobileSearch value={libraryQuery} onChange={setLibraryQuery} />
						) : (
							canAgent && (
								<MobileAgentToolbar
									agents={agents}
									loading={agentsLoading || busy || !connected}
									disabled={
										busy ||
										!connected ||
										agentsLoading ||
										agentsFailed ||
										!selectedAgentId
									}
									selectedAgentId={selectedAgentId}
									onSelectAgent={handleSelectAgent}
									onOpenHistory={() => setHistoryOpen(true)}
									onNewChat={() => agentRef.current?.newChat()}
								/>
							)
						)
					}
				/>
				{!inReader && connectionNotice}
				{tab === "agent" && selectedPaper && (
					<button
						type="button"
						className="flex min-h-11 shrink-0 items-center gap-2 px-4 text-sm"
						onClick={() => setTab("library")}
					>
						<ChevronLeft className="size-4 shrink-0" />
						<span className="shrink-0 font-medium">{t("reader.return")}</span>
						<span className="truncate text-muted-foreground">
							{selectedPaper.title}
						</span>
					</button>
				)}
				<MobileTabs
					tab={tab}
					onTab={changeTab}
					covered={inReader}
					library={library}
					agent={agent}
				/>
				{selectedPaper && (
					<EdgeSwipeBack
						key={selectedPaper.id}
						active={inReader}
						swipeEnabled={wide || readerMode !== "notes"}
						onBack={closeReader}
					>
						<MobileHeader
							title={selectedPaper.title}
							leading={
								<Button
									type="button"
									variant="ghost"
									size="icon"
									className="size-11"
									aria-label={t("reader.back")}
									onClick={closeReader}
								>
									<ChevronLeft className="size-6" />
								</Button>
							}
							trailing={
								<MobileReaderModeToggle
									wide={wide}
									mode={readerMode}
									onChange={setReaderMode}
								/>
							}
						/>
						{inReader && connectionNotice}
						<div className="min-h-0 flex-1">
							<MobileReaderPage
								active={inReader}
								canWrite={canWrite}
								canAgent={canAgent}
								paper={selectedPaper}
								mode={readerMode}
								scope={scope}
								connected={connected}
								wide={wide}
								pin={libraryState.pins.find(
									(pin) => pin.paper.id === selectedPaper.id,
								)}
								downloadProgress={libraryState.downloads.progress.get(
									selectedPaper.id,
								)}
								onDetails={(source) =>
									libraryState.showDetails(selectedPaper, source ?? {})
								}
								onModeChange={setReaderMode}
								onAsk={(prompt, source) => {
									setDraftRequest({ text: prompt, sources: [source] });
									setTab("agent");
								}}
							/>
						</div>
						{canAgent && pending > 0 && (
							<button
								className="min-h-11 shrink-0 bg-muted text-sm md:hidden"
								type="button"
								onClick={() => setTab("agent")}
							>
								{t("mobileShell.pending", { count: pending })}
							</button>
						)}
					</EdgeSwipeBack>
				)}
			</main>
			<MobileNav
				tab={tab}
				onTab={changeTab}
				onMenu={showMenu}
				pending={canAgent ? pending : 0}
				reading={inReader}
			>
				<MobileInbox
					share={share}
					onConsumed={clearShare}
					scope={scope}
					connected={connected}
					canWrite={canWrite}
					target={[status.hostName, status.vaultName]
						.filter(Boolean)
						.join(" · ")}
					open={inboxOpen}
					onOpenChange={setInboxOpen}
					libraryState={libraryState}
				/>
			</MobileNav>
			<MobileSidebar
				open={sidebarOpen}
				onOpenChange={setSidebarOpen}
				bridge={bridge}
				onForget={onForget}
				onResume={resume}
				swipe={!inReader}
			/>
		</div>
	);
}
