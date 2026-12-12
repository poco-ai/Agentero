import {
	ArrowLeft,
	Library,
	MessagesSquare,
	RotateCw,
	Search,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import agenteroLogo from "@/assets/agentero-logo.svg";
import { useBridgeStatus } from "@/components/mobile/hooks/use-bridge-status";
import { useMobileAgents } from "@/components/mobile/hooks/use-mobile-agents";
import { useMobilePapers } from "@/components/mobile/hooks/use-mobile-papers";
import { usePairOfferLinks } from "@/components/mobile/hooks/use-pair-offer-links";
import { emptyLibraryFilters } from "@/components/mobile/library-filters";
import { MobileAgentPage } from "@/components/mobile/mobile-agent-page";
import {
	EdgeSwipeBack,
	useHorizontalSwipe,
} from "@/components/mobile/mobile-gestures";
import { MobileHeader } from "@/components/mobile/mobile-header";
import {
	MobileAgentToolbar,
	MobileReaderModeToggle,
} from "@/components/mobile/mobile-header-actions";
import { MobileLibraryPage } from "@/components/mobile/mobile-library-page";
import { MobileNav, type MobileTab } from "@/components/mobile/mobile-nav";
import { MobilePairing } from "@/components/mobile/mobile-pairing";
import { MobileReaderPage } from "@/components/mobile/mobile-reader-page";
import { MobileSidebar } from "@/components/mobile/mobile-sidebar";
import type { MobileReaderMode } from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { bridgeResume } from "@/lib/bridge/client";
import { isTauri } from "@/lib/core/tauri";
import type { PaperMetadata } from "@/lib/paper/types";
import { clearMobileAgentStorage } from "./agent-storage";
import { MobileInbox } from "./mobile-inbox";
import { clearOfflineLibrary } from "./offline-library";

export default function MobileApp() {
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
	const [offer, setOffer] = useState<string | null>(null);
	usePairOfferLinks(setOffer, setShare);
	const clearOffer = useCallback(() => setOffer(null), []);
	const clearShare = useCallback(() => setShare(null), []);
	const { status } = bridge;
	const scope = JSON.stringify([
		status.serverId,
		status.vaultId ?? status.vaultName,
	]);
	useEffect(() => {
		if (status.lastError === "device_revoked") {
			clearMobileAgentStorage(scope);
			void clearOfflineLibrary(scope).catch(() => undefined);
		}
	}, [scope, status.lastError]);
	return (
		<MobileAppContent
			key={scope}
			scope={scope}
			bridge={bridge}
			share={share}
			offer={offer}
			clearOffer={clearOffer}
			clearShare={clearShare}
		/>
	);
}

function MobileAppContent({
	bridge,
	scope,
	share,
	offer,
	clearOffer,
	clearShare,
}: {
	share: string | null;
	offer: string | null;
	clearOffer: () => void;
	clearShare: () => void;
	bridge: ReturnType<typeof useBridgeStatus>;
	scope: string;
}) {
	const [busy, setBusy] = useState(false);
	const [pending, setPending] = useState(0);
	const [draftRequest, setDraftRequest] = useState<{
		prompt: string;
		id: number;
	} | null>(null);
	const consume = useCallback(() => setDraftRequest(null), []);
	const { t } = useTranslation("mobile");
	const [tab, setTab] = useState<MobileTab>("library");
	const [libraryQuery, setLibraryQuery] = useState("");
	const [libraryFilters, setLibraryFilters] = useState(emptyLibraryFilters);
	const [sidebarOpen, setSidebarOpen] = useState(false);
	const [pairingRequested, setPairingRequested] = useState(false);
	const [pendingOffer, setPendingOffer] = useState<string | null>(null);
	const [selectedPaper, setSelectedPaper] = useState<PaperMetadata | null>(
		null,
	);
	const [readerMode, setReaderMode] = useState<MobileReaderMode>("pdf");
	const [agentSessionId, setAgentSessionId] = useState<string | null>(null);
	const [historyOpen, setHistoryOpen] = useState(false);

	const { status, setStatus, pairPending } = bridge;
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
		selectedAgent,
		selectedAgentId,
		selectAgent,
	} = useMobileAgents({
		paired,
		connected,
		scope,
		agentVisible: tab === "agent" && status.canAgent !== false,
	});

	const acceptPairOffer = useCallback((offerUrl: string) => {
		setPendingOffer(offerUrl);
		setPairingRequested(true);
	}, []);
	useEffect(() => {
		if (offer) {
			acceptPairOffer(offer);
			clearOffer();
		}
	}, [offer, acceptPairOffer, clearOffer]);

	const clearLibraryFilters = useCallback(() => {
		setLibraryQuery("");
		setLibraryFilters(emptyLibraryFilters);
	}, []);

	useEffect(() => {
		if (paired) return;
		clearLibraryFilters();
		setSelectedPaper(null);
		setAgentSessionId(null);
	}, [paired, clearLibraryFilters]);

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

	const swipeHandlers = useHorizontalSwipe(
		({ dx, dy, fromEdge, durationMs }) => {
			if (sidebarOpen || (selectedPaper && tab === "library")) return;
			if (durationMs > 500 || Math.abs(dy) > 60) return;
			const horizontal = Math.abs(dx) > Math.abs(dy) * 1.25;
			if (!horizontal) return;
			if (dx > 60 && fromEdge) {
				setSidebarOpen(true);
				return;
			}
			if (dx < -60 && tab === "library") {
				setTab("agent");
				return;
			}
			if (dx > 60 && tab === "agent") {
				setTab("library");
			}
		},
	);

	if (!paired || pairingRequested) {
		return (
			<MobilePairing
				status={status}
				pending={pairPending}
				initialOffer={pendingOffer}
				onStatus={setStatus}
				onDone={() => {
					setPendingOffer(null);
					setPairingRequested(false);
				}}
			/>
		);
	}

	const inReader = tab === "library" && selectedPaper !== null;

	return (
		<div
			className="flex h-full min-h-0 overflow-hidden pb-(--mobile-safe-bottom) text-foreground md:pt-(--mobile-safe-top)"
			{...swipeHandlers}
		>
			<aside className="hidden w-20 shrink-0 flex-col items-center border-r bg-muted/25 py-6 md:flex">
				<button
					type="button"
					aria-label={t("settings.menu")}
					onClick={() => setSidebarOpen(true)}
				>
					<MobileBrand />
				</button>
				<MobileNav
					tab={tab}
					onTab={setTab}
					agentTemplate={selectedAgent?.template}
				/>
			</aside>
			<main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<MobileHeader
					title={inReader ? selectedPaper.title : t(`tabs.${tab}`)}
					status={status}
					statusLabel={
						connected ? t("settings.connected") : t("settings.offline")
					}
					brand={<MobileBrand />}
					brandButtonLabel={t("settings.menu")}
					onBrandClick={() => setSidebarOpen(true)}
					showBrand={!inReader}
					leading={
						inReader ? (
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label={t("reader.back")}
								onClick={closeReader}
							>
								<ArrowLeft className="size-4" />
							</Button>
						) : undefined
					}
					trailing={
						inReader ? (
							<MobileReaderModeToggle
								mode={readerMode}
								onChange={setReaderMode}
							/>
						) : tab === "library" ? (
							<div className="relative w-[min(10rem,38vw)] shrink-0">
								<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
								<Input
									value={libraryQuery}
									onChange={(event) => setLibraryQuery(event.target.value)}
									placeholder={t("library.search")}
									aria-label={t("library.search")}
									className="h-10 w-full pl-8 text-base md:text-sm"
								/>
							</div>
						) : (
							<MobileAgentToolbar
								agents={agents}
								loading={agentsLoading || busy}
								selectedAgentId={selectedAgentId}
								onSelectAgent={handleSelectAgent}
								onOpenHistory={() => !busy && setHistoryOpen(true)}
							/>
						)
					}
				/>
				<div
					className="h-(--mobile-header-height) shrink-0 md:hidden"
					aria-hidden="true"
				/>
				{connected && status.canWrite === false && (
					<p className="bg-muted px-2 py-1 text-center text-xs">
						{t("mobileShell.readOnly")}
					</p>
				)}
				{!connected && (
					<button
						type="button"
						className="flex min-h-10 items-center justify-center gap-2 bg-muted px-3 text-xs"
						onClick={() =>
							void bridgeResume()
								.then(setStatus)
								.catch(() => undefined)
						}
					>
						<RotateCw className="size-4" />
						{t("mobileShell.reconnect")}
					</button>
				)}
				<div className="min-h-0 flex-1 overflow-hidden">
					<div hidden={tab !== "library" || !!selectedPaper} className="h-full">
						<MobileLibraryPage
							canWrite={status.canWrite !== false}
							key={scope}
							scope={scope}
							connected={connected}
							libraryState={libraryState}
							papers={papers}
							loading={papersLoading}
							selected={selectedPaper}
							onSelect={setSelectedPaper}
							query={libraryQuery}
							filters={libraryFilters}
							onFiltersChange={setLibraryFilters}
							onClear={clearLibraryFilters}
						/>
					</div>
					{inReader && (
						<EdgeSwipeBack onBack={closeReader}>
							<MobileReaderPage
								canWrite={status.canWrite !== false}
								canAgent={status.canAgent !== false}
								key={selectedPaper.path || selectedPaper.id}
								paper={selectedPaper}
								mode={readerMode}
								scope={scope}
								connected={connected}
								onModeChange={setReaderMode}
								onAsk={(prompt) => {
									setDraftRequest({ prompt, id: Date.now() });
									setTab("agent");
								}}
							/>
						</EdgeSwipeBack>
					)}
					<div hidden={tab !== "agent"} className="h-full">
						{status.canAgent === false ? (
							<p className="p-6 text-muted-foreground text-sm">
								{t("mobileShell.agentDenied")}
							</p>
						) : (
							<MobileAgentPage
								key={JSON.stringify([scope, selectedAgentId])}
								selectedAgentId={selectedAgentId}
								sessionId={agentSessionId}
								onSessionId={setAgentSessionId}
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
						)}
					</div>
				</div>
				{inReader && pending > 0 && (
					<button
						className="min-h-11 bg-muted text-sm"
						type="button"
						onClick={() => setTab("agent")}
					>
						{t("mobileShell.pending", { count: pending })}
					</button>
				)}
				<div
					className={
						inReader
							? "hidden"
							: "flex items-center justify-around gap-1 border-t px-2 py-1 md:justify-end"
					}
				>
					<nav
						className="flex flex-1 md:hidden"
						aria-label={t("tabs.navigation")}
					>
						{(["library", "agent"] as const).map((id) => {
							const Icon = id === "library" ? Library : MessagesSquare;
							return (
								<button
									key={id}
									type="button"
									aria-current={tab === id ? "page" : undefined}
									onClick={() => setTab(id)}
									className="flex min-h-12 flex-1 items-center justify-center gap-2 rounded-xl text-muted-foreground text-sm aria-[current=page]:bg-muted aria-[current=page]:font-semibold aria-[current=page]:text-foreground"
								>
									<Icon className="size-5" />
									{id === "library" && selectedPaper
										? t("reader.pdf")
										: t(`tabs.${id}`)}
									{id === "agent" && pending > 0 && (
										<span className="rounded-full bg-primary px-2 text-primary-foreground">
											{pending}
										</span>
									)}
								</button>
							);
						})}
					</nav>
					{pending > 0 && (
						<button
							type="button"
							className="mr-auto hidden px-2 text-sm md:block"
							onClick={() => setTab("agent")}
						>
							{t("mobileShell.pending", { count: pending })}
						</button>
					)}
					<MobileInbox
						share={share}
						onConsumed={clearShare}
						scope={scope}
						connected={connected && status.canWrite !== false}
						refresh={() => libraryState.refresh()}
						onFind={(q) => {
							clearLibraryFilters();
							setLibraryQuery(q);
							setSelectedPaper(null);
							setTab("library");
						}}
					/>
				</div>
			</main>
			<MobileSidebar
				open={sidebarOpen}
				status={status}
				onClose={() => setSidebarOpen(false)}
				onStatus={setStatus}
				onPairAnother={() => {
					setPendingOffer(null);
					setPairingRequested(true);
				}}
			/>
		</div>
	);
}

function MobileBrand() {
	return <img src={agenteroLogo} alt="Agentero" className="size-8" />;
}
