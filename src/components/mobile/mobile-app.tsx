import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import agenteroLogo from "@/assets/agentero-logo.svg";
import { useBridgeStatus } from "@/components/mobile/hooks/use-bridge-status";
import { useMobileAgents } from "@/components/mobile/hooks/use-mobile-agents";
import { useMobilePapers } from "@/components/mobile/hooks/use-mobile-papers";
import { usePairOfferLinks } from "@/components/mobile/hooks/use-pair-offer-links";
import { MobileAgentPage } from "@/components/mobile/mobile-agent-page";
import { EdgeSwipeBack } from "@/components/mobile/mobile-gestures";
import { MobileHeader } from "@/components/mobile/mobile-header";
import {
	MobileAgentToolbar,
	MobileReaderModeToggle,
} from "@/components/mobile/mobile-header-actions";
import { MobileLibraryPage } from "@/components/mobile/mobile-library-page";
import { MobileNav, type MobileTab } from "@/components/mobile/mobile-nav";
import { MobilePairing } from "@/components/mobile/mobile-pairing";
import { MobileReaderPage } from "@/components/mobile/mobile-reader-page";
import { MobileRecommendPage } from "@/components/mobile/mobile-recommend-page";
import { MobileSidebar } from "@/components/mobile/mobile-sidebar";
import type { MobileRecommendationItem } from "@/components/mobile/recommend/types";
import { useMobileRecommend } from "@/components/mobile/recommend/use-mobile-recommend";
import type {
	MobileAgentHandoff,
	MobileReaderMode,
} from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/core/utils";
import type { PaperMetadata } from "@/lib/paper/types";

function recommendationToPaper(item: MobileRecommendationItem): PaperMetadata {
	return {
		path: "",
		id: `rec:${item.id}`,
		type: item.source === "desktop-arxiv" ? "arxiv" : "pdf",
		title: item.title,
		authors: item.authors,
		year: item.publishedAt
			? Number(item.publishedAt.slice(0, 4)) || undefined
			: undefined,
		abstract: item.summary,
		tags: [],
		status: "completed",
		is_read: false,
		added_at: item.publishedAt ?? "",
		updated_at: item.publishedAt ?? "",
		pdf_url: item.pdfUrl ?? null,
		source_url: item.externalUrl ?? null,
		arxiv_id: item.source === "desktop-arxiv" ? item.id : null,
	};
}

export default function MobileApp() {
	const { t } = useTranslation("mobile");
	const [tab, setTab] = useState<MobileTab>("library");
	const [libraryQuery, setLibraryQuery] = useState("");
	const [sidebarOpen, setSidebarOpen] = useState(false);
	const [pairingRequested, setPairingRequested] = useState(false);
	const [pendingOffer, setPendingOffer] = useState<string | null>(null);
	const [selectedPaper, setSelectedPaper] = useState<PaperMetadata | null>(
		null,
	);
	const [readerMode, setReaderMode] = useState<MobileReaderMode>("pdf");
	const [readerChromeVisible, setReaderChromeVisible] = useState(true);
	const [agentSessionId, setAgentSessionId] = useState<string | null>(null);
	const [agentHandoff, setAgentHandoff] = useState<MobileAgentHandoff | null>(
		null,
	);
	const [historyOpen, setHistoryOpen] = useState(false);

	const { status, setStatus, pairPending } = useBridgeStatus();
	const paired = status.paired;
	const connected = status.connected;

	const {
		papers,
		loading: papersLoading,
		refresh: refreshPapers,
		togglePaperRead,
	} = useMobilePapers({
		paired,
		connected,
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
		agentVisible: tab === "agent" || selectedPaper !== null,
	});

	const recommend = useMobileRecommend({
		paired,
		connected,
		visible: tab === "discover",
	});

	const acceptPairOffer = useCallback((offerUrl: string) => {
		setPendingOffer(offerUrl);
		setPairingRequested(true);
	}, []);
	usePairOfferLinks(acceptPairOffer);

	useEffect(() => {
		if (paired) return;
		setSelectedPaper(null);
		setAgentSessionId(null);
		setAgentHandoff(null);
	}, [paired]);

	const openPaper = useCallback((paper: PaperMetadata) => {
		setSelectedPaper(paper);
		setReaderMode("pdf");
		setReaderChromeVisible(true);
	}, []);

	const closeReader = useCallback(() => {
		setSelectedPaper(null);
		setReaderMode("pdf");
		setReaderChromeVisible(true);
	}, []);

	const handleSelectAgent = useCallback(
		(agentId: string) => {
			if (agentId === selectedAgentId) return;
			selectAgent(agentId);
			setAgentSessionId(null);
		},
		[selectedAgentId, selectAgent],
	);

	const handleNewAgentChat = useCallback(() => {
		setAgentSessionId(null);
		setAgentHandoff(null);
	}, []);

	const handleContinueInAgent = useCallback((handoff: MobileAgentHandoff) => {
		setSelectedPaper(null);
		setReaderMode("pdf");
		setReaderChromeVisible(true);
		setAgentHandoff(handoff);
		if (handoff.sessionId) {
			setAgentSessionId(handoff.sessionId);
		}
		setTab("agent");
	}, []);

	const handleAskRecommendedPaper = useCallback(
		(item: MobileRecommendationItem) => {
			setAgentSessionId(null);
			setAgentHandoff({
				id: String(Date.now()),
				paperTitle: item.title,
				prompt: `Please summarize the key contributions, methodology, and potential impact of this paper:\n\nTitle: ${item.title}\nAuthors: ${item.authors.join(", ")}\nAbstract: ${item.summary}`,
			});
			setTab("agent");
		},
		[],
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

	const inReader = selectedPaper !== null;
	const showHeader = !inReader || readerMode === "notes" || readerChromeVisible;

	return (
		<div className="mobile-shell flex h-dvh min-h-0 overflow-hidden bg-background text-foreground">
			{/* Tablet / landscape left rail */}
			<aside className="hidden w-20 shrink-0 flex-col items-center border-r bg-muted/25 py-6 md:flex">
				<button
					type="button"
					aria-label={t("settings.menu")}
					onClick={() => setSidebarOpen(true)}
					className="rounded-xl p-1 transition-transform active:scale-95"
				>
					<MobileBrand />
				</button>
				<MobileNav
					tab={tab}
					onTab={(next) => {
						if (inReader) closeReader();
						setTab(next);
					}}
					variant="rail"
					agentTemplate={selectedAgent?.template}
				/>
			</aside>

			<main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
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
					className={cn(
						inReader && "transition-all duration-200 ease-out",
						!showHeader &&
							"pointer-events-none -translate-y-full opacity-0 absolute inset-x-0 top-0",
					)}
					leading={
						inReader ? (
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								className="size-9 rounded-xl"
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
								onChange={(next) => {
									setReaderMode(next);
									setReaderChromeVisible(true);
								}}
							/>
						) : tab === "agent" ? (
							<MobileAgentToolbar
								agents={agents}
								loading={agentsLoading}
								selectedAgentId={selectedAgentId}
								onSelectAgent={handleSelectAgent}
								onNewChat={handleNewAgentChat}
								onOpenHistory={() => setHistoryOpen(true)}
							/>
						) : undefined
					}
				/>

				<div className="min-h-0 flex-1 overflow-hidden">
					{inReader ? (
						<EdgeSwipeBack onBack={closeReader}>
							<MobileReaderPage
								paper={selectedPaper}
								mode={readerMode}
								connected={connected}
								selectedAgentId={selectedAgentId}
								chromeVisible={readerChromeVisible}
								onChromeVisibilityChange={setReaderChromeVisible}
								onContinueInAgent={handleContinueInAgent}
							/>
						</EdgeSwipeBack>
					) : tab === "library" ? (
						<MobileLibraryPage
							papers={papers}
							loading={papersLoading}
							selected={selectedPaper}
							onSelect={openPaper}
							onRefresh={() => void refreshPapers()}
							onToggleRead={(paper) => void togglePaperRead(paper)}
							query={libraryQuery}
							onQueryChange={setLibraryQuery}
						/>
					) : tab === "discover" ? (
						<MobileRecommendPage
							items={recommend.items}
							loading={recommend.loading}
							error={recommend.error}
							connected={connected}
							config={recommend.config}
							onUpdateConfig={recommend.updateConfig}
							onRefresh={recommend.refresh}
							onOpenPdf={(item) => openPaper(recommendationToPaper(item))}
							onAskAgent={handleAskRecommendedPaper}
						/>
					) : (
						<MobileAgentPage
							key={selectedAgentId ?? "default"}
							selectedAgentId={selectedAgentId}
							sessionId={agentSessionId}
							onSessionId={setAgentSessionId}
							historyOpen={historyOpen}
							onHistoryOpenChange={setHistoryOpen}
							handoff={agentHandoff}
							onClearHandoff={() => setAgentHandoff(null)}
						/>
					)}
				</div>

				{/* Phone bottom tab bar (hidden inside full-screen PDF reader) */}
				{!inReader ? (
					<MobileNav
						tab={tab}
						onTab={setTab}
						variant="bottom"
						agentTemplate={selectedAgent?.template}
					/>
				) : null}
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
	return <img src={agenteroLogo} alt="Agentero" className="size-7" />;
}
