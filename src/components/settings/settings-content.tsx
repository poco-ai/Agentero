import {
	Bot,
	ChartColumn,
	CloudUpload,
	Compass,
	FlaskConical,
	Info,
	Keyboard,
	Languages,
	LayoutTemplate,
	Paintbrush,
	Search,
	Server,
	SlidersHorizontal,
	Smartphone,
	Stethoscope,
	UserRound,
	Wand2,
	X,
} from "lucide-react";
import {
	Fragment,
	lazy,
	memo,
	type KeyboardEvent as ReactKeyboardEvent,
	Suspense,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	findSettingsRow,
	type SettingsSearchHit,
	searchSettings,
} from "@/components/settings/settings-search";
import { SettingsSearchResults } from "@/components/settings/settings-search-results";
import type {
	SettingsHostContext,
	SettingsSection,
} from "@/components/settings/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { accountSurfaceEnabled } from "@/features/account/visibility";
import { scrollBehavior } from "@/lib/core/motion";
import { cn } from "@/lib/core/utils";
import {
	broadcastOnboardingRequest,
	broadcastTourRequest,
} from "@/lib/onboarding/api";
import type { AppSettings } from "@/lib/settings";
import { closeSettingsWindow } from "@/lib/shell/settings-window";
import {
	getRemoteSessionMeta,
	isRemoteVaultHandle,
	remoteSessionIdFromHandle,
} from "@/lib/vault/remote/remote-vault";

// Panes load per section instead of riding along with the settings shell:
// importing them statically pulled the whole surface (agent pane + model picker
// + translate) into the first paint. The *current* section is preloaded next to
// the shell (see `preloadSettingsPane`), so only the sections you actually visit
// pay for a chunk — a lazy default pane would just move the stall after render.
const PANE_LOADERS = {
	account: () => import("@/components/settings/panes/account-pane"),
	general: () => import("@/components/settings/panes/general-pane"),
	activity: () => import("@/components/settings/panes/activity-pane"),
	appearance: () => import("@/components/settings/panes/appearance-pane"),
	agent: () => import("@/components/settings/panes/agent-pane"),
	translate: () => import("@/components/settings/panes/translate-pane"),
	layout: () => import("@/components/settings/panes/layout-pane"),
	experimental: () => import("@/components/settings/panes/experimental-pane"),
	doctor: () => import("@/components/settings/panes/doctor-pane"),
	keyboard: () => import("@/components/settings/panes/keyboard-pane"),
	"remote-access": () =>
		import("@/components/settings/panes/remote-access-pane"),
	servers: () => import("@/components/settings/panes/servers-pane"),
	sync: () => import("@/components/settings/panes/sync-pane"),
	about: () => import("@/components/settings/panes/about-pane"),
} satisfies Record<SettingsSection, () => Promise<unknown>>;

/**
 * Warm the chunk for `section` before the shell renders. Module promises are
 * cached, so the matching `lazy()` below resolves without a second request.
 */
function sectionVisible(id: SettingsSection): boolean {
	if (!accountSurfaceEnabled && id === "account") return false;
	return true;
}

export function preloadSettingsPane(section: string): Promise<unknown> {
	const requested = sectionVisible(section as SettingsSection)
		? section
		: "general";
	const load =
		PANE_LOADERS[requested as SettingsSection] ?? PANE_LOADERS.general;
	return load();
}

// memo(): visited panes stay mounted across section switches; without this
// every switch re-rendered ALL mounted panes (agent pane is ~1.5k lines).
const AccountPane = memo(
	lazy(() => PANE_LOADERS.account().then((m) => ({ default: m.AccountPane }))),
);
const GeneralPane = memo(
	lazy(() => PANE_LOADERS.general().then((m) => ({ default: m.GeneralPane }))),
);
const ActivityPane = memo(
	lazy(() =>
		PANE_LOADERS.activity().then((m) => ({ default: m.ActivityPane })),
	),
);
const AppearancePane = memo(
	lazy(() =>
		PANE_LOADERS.appearance().then((m) => ({ default: m.AppearancePane })),
	),
);
const AgentPane = memo(
	lazy(() => PANE_LOADERS.agent().then((m) => ({ default: m.AgentPane }))),
);
const RemoteAgentPane = memo(
	lazy(() =>
		PANE_LOADERS.agent().then((m) => ({ default: m.RemoteAgentPane })),
	),
);
const TranslatePane = memo(
	lazy(() =>
		PANE_LOADERS.translate().then((m) => ({ default: m.TranslatePane })),
	),
);
const LayoutPane = memo(
	lazy(() => PANE_LOADERS.layout().then((m) => ({ default: m.LayoutPane }))),
);
const ExperimentalPane = memo(
	lazy(() =>
		PANE_LOADERS.experimental().then((m) => ({
			default: m.ExperimentalPane,
		})),
	),
);
const DoctorPane = memo(
	lazy(() => PANE_LOADERS.doctor().then((m) => ({ default: m.DoctorPane }))),
);
const KeyboardPane = memo(
	lazy(() =>
		PANE_LOADERS.keyboard().then((m) => ({ default: m.KeyboardPane })),
	),
);
const RemoteAccessPane = memo(
	lazy(() =>
		PANE_LOADERS["remote-access"]().then((m) => ({
			default: m.RemoteAccessPane,
		})),
	),
);
const ServersPane = memo(
	lazy(() => PANE_LOADERS.servers().then((m) => ({ default: m.ServersPane }))),
);
const SyncPane = memo(
	lazy(() => PANE_LOADERS.sync().then((m) => ({ default: m.SyncPane }))),
);
const AboutPane = memo(
	lazy(() => PANE_LOADERS.about().then((m) => ({ default: m.AboutPane }))),
);

const NAV: {
	id: SettingsSection;
	icon: typeof Bot;
	dividerBefore?: boolean;
}[] = [
	{ id: "account", icon: UserRound },
	{ id: "general", icon: SlidersHorizontal },
	{ id: "appearance", icon: Paintbrush },
	{ id: "activity", icon: ChartColumn },
	{ id: "agent", icon: Bot, dividerBefore: true },
	{ id: "translate", icon: Languages },
	{ id: "layout", icon: LayoutTemplate },
	{ id: "remote-access", icon: Smartphone },
	{ id: "servers", icon: Server },
	{ id: "sync", icon: CloudUpload },
	{ id: "experimental", icon: FlaskConical },
	{ id: "doctor", icon: Stethoscope, dividerBefore: true },
	{ id: "keyboard", icon: Keyboard },
	{ id: "about", icon: Info },
];

/** Visible stand-in while a pane chunk is still evaluating. */
function PaneFallback() {
	const { t } = useTranslation("common");
	return (
		<div className="flex flex-col gap-4" role="status" aria-busy="true">
			<span className="sr-only">{t("loading")}</span>
			<Skeleton className="h-6 w-40" />
			<Skeleton className="h-10 w-full" />
			<Skeleton className="h-10 w-full" />
			<Skeleton className="h-10 w-4/5" />
			<Skeleton className="h-24 w-full" />
		</div>
	);
}

type SettingsContentProps = {
	section: SettingsSection;
	onSectionChange: (section: SettingsSection) => void;
	settings: AppSettings;
	onChange: (next: AppSettings) => void;
	/** Renders a close (X) button when provided (modal mode). */
	onClose?: () => void;
	/** aria-labelledby id supplied by a dialog wrapper. */
	titleId?: string;
	/** Active vault path — remote handles switch Agent settings to the SSH host. */
	vaultPath?: string | null;
};

/** Settings navigation + panes; used by the native settings window and the modal fallback. */
export function SettingsContent({
	section,
	onSectionChange,
	settings,
	onChange,
	onClose,
	titleId,
	vaultPath = null,
}: SettingsContentProps) {
	const { t } = useTranslation(["settings", "common", "shortcuts", "app"]);
	const fallbackTitleId = useId();
	const headingId = titleId ?? fallbackTitleId;
	const navItems = useMemo(
		() => NAV.filter((item) => sectionVisible(item.id)),
		[],
	);
	const activeSection =
		sectionVisible(section) && section in PANE_LOADERS ? section : "general";

	useEffect(() => {
		if (activeSection !== section) onSectionChange(activeSection);
	}, [activeSection, onSectionChange, section]);

	// Keep visited panes mounted (hidden when inactive) so switching sections
	// doesn't unmount/remount them — avoids re-running their load effects
	// (agent list, connector status, cache stats, dynamic imports) and makes
	// section switches instant instead of re-fetching on every visit.
	const [visitedSections, setVisitedSections] = useState<SettingsSection[]>([
		activeSection,
	]);
	useEffect(() => {
		setVisitedSections((prev) =>
			prev.includes(activeSection) ? prev : [...prev, activeSection],
		);
	}, [activeSection]);

	// Warm every pane chunk in the background shortly after the window opens.
	// Only the initial section is preloaded at boot; without this, the FIRST
	// click on any other section pays for its chunk fetch + evaluation right
	// on the click (seconds on a busy machine / dev server) — perceived as the
	// settings UI "freezing". Sequential + staggered so the warm-up never
	// contends with the main window.
	useEffect(() => {
		let cancelled = false;
		const sections = (Object.keys(PANE_LOADERS) as SettingsSection[]).filter(
			(id) => sectionVisible(id),
		);
		let i = 0;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const warmNext = () => {
			if (cancelled || i >= sections.length) return;
			const load = PANE_LOADERS[sections[i++]];
			void load().finally(() => {
				if (!cancelled) timer = setTimeout(warmNext, 120);
			});
		};
		timer = setTimeout(warmNext, 300);
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, []);
	const contentScrollRef = useRef<HTMLDivElement>(null);
	const navListRef = useRef<HTMLUListElement>(null);
	const navItemRefs = useRef<
		Partial<Record<SettingsSection, HTMLButtonElement>>
	>({});
	const [searchQuery, setSearchQuery] = useState("");
	const searching = searchQuery.trim().length > 0;
	const searchHits = useMemo(
		() =>
			searching
				? // Catalog keys are dynamic strings; the typed t() only accepts literals.
					searchSettings(searchQuery, t as (key: string) => string)
				: [],
		[searchQuery, searching, t],
	);
	const [pendingSearchTarget, setPendingSearchTarget] = useState<{
		section: SettingsSection;
		label: string;
	} | null>(null);
	const preSearchScrollTop = useRef<number | null>(null);
	const [navIndicator, setNavIndicator] = useState<{
		top: number;
		height: number;
	} | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: section intentionally triggers a scroll-to-top on switch
	useEffect(() => {
		contentScrollRef.current?.scrollTo({ top: 0, behavior: scrollBehavior() });
	}, [activeSection]);

	// Slide the sidebar highlight to the active item (motion-17).
	const measureNavIndicator = useCallback(() => {
		const list = navListRef.current;
		const btn = navItemRefs.current[activeSection];
		if (!list || !btn) return;
		const listRect = list.getBoundingClientRect();
		const btnRect = btn.getBoundingClientRect();
		setNavIndicator({
			top: btnRect.top - listRect.top + list.scrollTop,
			height: btnRect.height,
		});
	}, [activeSection]);

	useEffect(() => {
		measureNavIndicator();
		const list = navListRef.current;
		if (!list) return;
		const onScroll = () => measureNavIndicator();
		list.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("resize", measureNavIndicator);
		return () => {
			list.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", measureNavIndicator);
		};
	}, [measureNavIndicator]);

	const hostContext = useMemo((): SettingsHostContext => {
		if (vaultPath && isRemoteVaultHandle(vaultPath)) {
			const sessionId = remoteSessionIdFromHandle(vaultPath);
			const meta = getRemoteSessionMeta();
			if (sessionId && meta && meta.sessionId === sessionId) {
				const label =
					meta.host.trim() ||
					meta.displayName.split(":")[0]?.trim() ||
					t("host.remote");
				return {
					kind: "remote",
					label,
					sessionId,
					host: meta.host,
					remotePath: meta.remotePath,
				};
			}
			if (sessionId) {
				return {
					kind: "remote",
					label: t("host.remote"),
					sessionId,
					host: "",
					remotePath: "",
				};
			}
		}
		return { kind: "local" };
	}, [vaultPath, t]);

	const patch = useCallback(
		(partial: Partial<AppSettings>) => onChange({ ...settings, ...partial }),
		[onChange, settings],
	);

	const selectSection = useCallback(
		(id: SettingsSection) => {
			setSearchQuery("");
			setPendingSearchTarget(null);
			void preloadSettingsPane(id);
			onSectionChange(id);
		},
		[onSectionChange],
	);

	const openSearchHit = useCallback(
		(hit: SettingsSearchHit) => {
			selectSection(hit.section);
			setPendingSearchTarget({ section: hit.section, label: hit.label });
		},
		[selectSection],
	);

	// Restore the pane scroll position when leaving search without navigating.
	useEffect(() => {
		const content = contentScrollRef.current;
		if (!content) return;
		if (searching) {
			preSearchScrollTop.current ??= content.scrollTop;
			content.scrollTo({ top: 0 });
			return;
		}
		const previous = preSearchScrollTop.current;
		preSearchScrollTop.current = null;
		if (previous !== null && !pendingSearchTarget) {
			content.scrollTo({ top: previous });
		}
	}, [searching, pendingSearchTarget]);

	// Wait for the target pane to mount, then scroll to the row and flash it.
	useEffect(() => {
		if (!pendingSearchTarget || activeSection !== pendingSearchTarget.section) {
			return;
		}
		const label = pendingSearchTarget.label;
		let cancelled = false;
		let frame = 0;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let flashed: HTMLElement | null = null;
		const started = performance.now();
		const attempt = () => {
			if (cancelled) return;
			const pane = contentScrollRef.current?.querySelector<HTMLElement>(
				'[data-settings-pane][data-active="true"]',
			);
			const row = pane ? findSettingsRow(pane, label) : null;
			if (!row) {
				if (performance.now() - started < 4000) {
					frame = requestAnimationFrame(attempt);
				} else {
					setPendingSearchTarget(null);
				}
				return;
			}
			flashed = row;
			row.scrollIntoView({ block: "center", behavior: scrollBehavior() });
			row.classList.add("settings-search-flash");
			timer = setTimeout(() => {
				row.classList.remove("settings-search-flash");
				setPendingSearchTarget(null);
			}, 1500);
		};
		frame = requestAnimationFrame(attempt);
		return () => {
			cancelled = true;
			cancelAnimationFrame(frame);
			if (timer) clearTimeout(timer);
			flashed?.classList.remove("settings-search-flash");
		};
	}, [activeSection, pendingSearchTarget]);

	const onNavItemKeyDown = useCallback(
		(
			event: ReactKeyboardEvent<HTMLButtonElement>,
			current: SettingsSection,
		) => {
			const ids = navItems.map((item) => item.id);
			const index = ids.indexOf(current);
			if (index < 0) return;
			let next = index;
			if (event.key === "ArrowDown" || event.key === "ArrowRight") {
				next = Math.min(ids.length - 1, index + 1);
			} else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
				next = Math.max(0, index - 1);
			} else if (event.key === "Home") {
				next = 0;
			} else if (event.key === "End") {
				next = ids.length - 1;
			} else {
				return;
			}
			if (next === index) return;
			event.preventDefault();
			const id = ids[next];
			selectSection(id);
			navItemRefs.current[id]?.focus();
		},
		[navItems, selectSection],
	);

	return (
		<>
			{/* Sidebar — macOS System Settings weight (heavier material). */}
			<nav
				data-settings-sidebar
				className="flex w-12 sm:w-[11.5rem] shrink-0 select-none flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground"
				aria-label={t("title")}
			>
				{/* Modal fallback only: native window already shows the title in its title bar. */}
				{onClose ? (
					<div className="flex items-center justify-between gap-1 px-3 pt-3 pb-2">
						<span id={headingId} className="font-semibold text-sm leading-none">
							{t("title")}
						</span>
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							className="shrink-0"
							aria-label={t("common:close")}
							onClick={onClose}
						>
							<X className="size-3.5" />
						</Button>
					</div>
				) : null}
				<div
					className={cn(
						"hidden shrink-0 px-2 pb-4 sm:block",
						onClose ? "pt-2" : "pt-3",
					)}
				>
					<div className="relative">
						<Search
							aria-hidden
							className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
						/>
						<Input
							value={searchQuery}
							placeholder={t("search.placeholder")}
							aria-label={t("search.placeholder")}
							className="h-8 border-sidebar-border bg-sidebar-accent/40 pr-8 pl-8"
							onChange={(event) => {
								setSearchQuery(event.target.value);
								setPendingSearchTarget(null);
							}}
							onKeyDown={(event) => {
								if (event.key === "Escape" && searchQuery) {
									event.preventDefault();
									event.stopPropagation();
									setSearchQuery("");
									return;
								}
								if (event.key === "Enter" && searchHits[0]) {
									event.preventDefault();
									openSearchHit(searchHits[0]);
								}
							}}
						/>
						{searchQuery ? (
							<button
								type="button"
								aria-label={t("search.clear")}
								className="absolute top-1/2 right-1 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none transition-[color,background-color] duration-[var(--motion-duration-micro)] ease-[var(--motion-ease-out)] hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-1 focus-visible:ring-sidebar-ring"
								onClick={() => {
									setSearchQuery("");
									setPendingSearchTarget(null);
								}}
							>
								<X aria-hidden className="size-3.5" />
							</button>
						) : null}
					</div>
				</div>
				<ul
					ref={navListRef}
					className={cn(
						"agentero-scroll relative flex min-h-0 flex-1 flex-col gap-0.5 overscroll-y-contain px-2 pb-2",
						!onClose && "max-sm:pt-3",
					)}
				>
					{navIndicator ? (
						<span
							aria-hidden
							className="pointer-events-none absolute inset-x-2 top-0 z-0 rounded-md bg-sidebar-primary transition-[transform,height] duration-[var(--motion-duration-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none will-change-transform"
							style={{
								height: navIndicator.height,
								transform: `translate3d(0, ${navIndicator.top}px, 0)`,
							}}
						/>
					) : null}
					{navItems.map((item) => {
						const Icon = item.icon;
						const active = activeSection === item.id;
						return (
							<Fragment key={item.id}>
								{item.dividerBefore ? (
									<li
										aria-hidden
										className="relative z-10 mx-1 my-1.5 border-t border-sidebar-border/80"
									/>
								) : null}
								<li className="relative z-10">
									<button
										id={`settings-nav-${item.id}`}
										ref={(el) => {
											if (el) navItemRefs.current[item.id] = el;
											else delete navItemRefs.current[item.id];
										}}
										type="button"
										aria-current={active ? "page" : undefined}
										className={cn(
											"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-none",
											"transition-[color,background-color,transform,opacity] duration-[var(--motion-duration-micro)] ease-[var(--motion-ease-out)]",
											"focus-visible:ring-1 focus-visible:ring-sidebar-ring",
											"active:scale-[0.98]",
											active
												? "font-medium text-sidebar-primary-foreground"
												: "text-sidebar-foreground/90 hover:bg-sidebar-accent/70 hover:text-sidebar-accent-foreground",
										)}
										onClick={() => selectSection(item.id)}
										onPointerEnter={() => {
											void preloadSettingsPane(item.id);
										}}
										onFocus={() => {
											void preloadSettingsPane(item.id);
										}}
										onKeyDown={(event) => onNavItemKeyDown(event, item.id)}
									>
										<Icon
											className={cn(
												"size-3.5 shrink-0",
												active ? "opacity-100" : "opacity-75",
											)}
											aria-hidden
										/>
										<span className="truncate max-sm:sr-only">
											{t(`nav.${item.id}`)}
										</span>
									</button>
								</li>
							</Fragment>
						);
					})}
				</ul>

				{/* Sidebar footer: replay the first-run wizard / feature tour. */}
				<div className="flex flex-col gap-1.5 border-t border-sidebar-border px-2 py-2">
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="w-full border-sidebar-border bg-sidebar/40 hover:bg-sidebar-accent"
						onClick={() => {
							broadcastOnboardingRequest();
							closeSettingsWindow();
						}}
					>
						<Wand2 data-icon="inline-start" />
						<span className="max-sm:sr-only">{t("nav.quickSetup")}</span>
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="w-full border-sidebar-border bg-sidebar/40 hover:bg-sidebar-accent"
						onClick={() => {
							broadcastTourRequest();
							closeSettingsWindow();
						}}
					>
						<Compass data-icon="inline-start" />
						<span className="max-sm:sr-only">{t("nav.featureTour")}</span>
					</Button>
				</div>
			</nav>

			{/* Content */}
			<div
				ref={contentScrollRef}
				data-settings-content
				className="agentero-scroll min-w-0 flex-1 overscroll-y-contain bg-background"
			>
				{searching ? (
					<div className="px-3 py-5 sm:px-6">
						<SettingsSearchResults
							query={searchQuery.trim()}
							hits={searchHits}
							onSelect={openSearchHit}
						/>
					</div>
				) : null}
				<div className="px-3 py-5 sm:px-6" hidden={searching}>
					{/* One boundary per pane: a section still loading must not blank out
					    the panes already visited and kept mounted next to it. */}
					{visitedSections.includes("general") && (
						<div
							data-settings-pane
							data-active={activeSection === "general" ? "true" : "false"}
							hidden={activeSection !== "general"}
						>
							<Suspense fallback={<PaneFallback />}>
								<GeneralPane
									settings={settings}
									patch={patch}
									hostContext={hostContext}
									vaultPath={vaultPath}
								/>
							</Suspense>
						</div>
					)}
					{visitedSections.includes("activity") && (
						<div
							data-settings-pane
							data-active={activeSection === "activity" ? "true" : "false"}
							hidden={activeSection !== "activity"}
						>
							<Suspense fallback={<PaneFallback />}>
								<ActivityPane vaultPath={vaultPath} />
							</Suspense>
						</div>
					)}
					{visitedSections.includes("appearance") && (
						<div
							data-settings-pane
							data-active={activeSection === "appearance" ? "true" : "false"}
							hidden={activeSection !== "appearance"}
						>
							<Suspense fallback={<PaneFallback />}>
								<AppearancePane
									theme={settings.theme}
									uiTheme={settings.uiTheme}
									locale={settings.locale}
									uiScale={settings.uiScale}
									soundEnabled={settings.soundEnabled}
									editorFontSize={settings.editorFontSize}
									interfaceFontFamily={settings.interfaceFontFamily}
									textFontFamily={settings.textFontFamily}
									monoFontFamily={settings.monoFontFamily}
									editorLineHeight={settings.editorLineHeight}
									showEditorToolbar={settings.showEditorToolbar}
									wikiEmbedFontSize={settings.wikiEmbedFontSize}
									markdownMaxWidth={settings.markdownMaxWidth}
									plazaEnabled={settings.plazaEnabled}
									pdfScrollStrategy={settings.pdfScrollStrategy}
									pdfVimKeys={settings.pdfVimKeys}
									pdfSpreadMode={settings.pdfSpreadMode}
									pdfTranslateTab={settings.pdfTranslateTab}
									pdfSentenceHover={settings.pdfSentenceHover}
									pdfCommentDisplay={settings.pdfCommentDisplay}
									vimMode={settings.vimMode}
									patch={patch}
								/>
							</Suspense>
						</div>
					)}
					{visitedSections.includes("agent") && (
						<div
							data-settings-pane
							data-active={activeSection === "agent" ? "true" : "false"}
							hidden={activeSection !== "agent"}
						>
							<Suspense fallback={<PaneFallback />}>
								{hostContext.kind === "remote" ? (
									<RemoteAgentPane
										settings={settings}
										patch={patch}
										hostContext={hostContext}
									/>
								) : (
									<AgentPane
										settings={settings}
										patch={patch}
										onOpenDiagnostics={() => onSectionChange("doctor")}
									/>
								)}
							</Suspense>
						</div>
					)}
					{visitedSections.includes("translate") && (
						<div
							data-settings-pane
							data-active={activeSection === "translate" ? "true" : "false"}
							hidden={activeSection !== "translate"}
						>
							<Suspense fallback={<PaneFallback />}>
								<TranslatePane
									settings={settings}
									vaultPath={vaultPath}
									patch={patch}
									onOpenAgentSettings={() => onSectionChange("agent")}
								/>
							</Suspense>
						</div>
					)}
					{visitedSections.includes("layout") && (
						<div
							data-settings-pane
							data-active={activeSection === "layout" ? "true" : "false"}
							hidden={activeSection !== "layout"}
						>
							<Suspense fallback={<PaneFallback />}>
								<LayoutPane
									settings={settings}
									patch={patch}
									vaultPath={vaultPath}
									hostContext={hostContext}
								/>
							</Suspense>
						</div>
					)}
					{visitedSections.includes("doctor") && (
						<div
							data-settings-pane
							data-active={activeSection === "doctor" ? "true" : "false"}
							hidden={activeSection !== "doctor"}
						>
							<Suspense fallback={<PaneFallback />}>
								<DoctorPane vaultPath={vaultPath} hostContext={hostContext} />
							</Suspense>
						</div>
					)}
					{visitedSections.includes("keyboard") && (
						<div
							data-settings-pane
							data-active={activeSection === "keyboard" ? "true" : "false"}
							hidden={activeSection !== "keyboard"}
						>
							<Suspense fallback={<PaneFallback />}>
								<KeyboardPane
									settings={settings}
									shortcutOverrides={settings.shortcutOverrides}
									patch={patch}
								/>
							</Suspense>
						</div>
					)}
					{visitedSections.includes("remote-access") && (
						<div
							data-settings-pane
							data-active={activeSection === "remote-access" ? "true" : "false"}
							hidden={activeSection !== "remote-access"}
						>
							<Suspense fallback={<PaneFallback />}>
								<RemoteAccessPane vaultPath={vaultPath} />
							</Suspense>
						</div>
					)}
					{visitedSections.includes("servers") && (
						<div
							data-settings-pane
							data-active={activeSection === "servers" ? "true" : "false"}
							hidden={activeSection !== "servers"}
						>
							<Suspense fallback={<PaneFallback />}>
								<ServersPane />
							</Suspense>
						</div>
					)}
					{visitedSections.includes("sync") && (
						<div
							data-settings-pane
							data-active={activeSection === "sync" ? "true" : "false"}
							hidden={activeSection !== "sync"}
						>
							<Suspense fallback={<PaneFallback />}>
								<SyncPane vaultPath={vaultPath} />
							</Suspense>
						</div>
					)}
					{visitedSections.includes("experimental") && (
						<div
							data-settings-pane
							data-active={activeSection === "experimental" ? "true" : "false"}
							hidden={activeSection !== "experimental"}
						>
							<Suspense fallback={<PaneFallback />}>
								<ExperimentalPane settings={settings} patch={patch} />
							</Suspense>
						</div>
					)}
					{visitedSections.includes("account") && (
						<div
							data-settings-pane
							data-active={activeSection === "account" ? "true" : "false"}
							hidden={activeSection !== "account"}
						>
							<Suspense fallback={<PaneFallback />}>
								<AccountPane />
							</Suspense>
						</div>
					)}
					{visitedSections.includes("about") && (
						<div
							data-settings-pane
							data-active={activeSection === "about" ? "true" : "false"}
							hidden={activeSection !== "about"}
						>
							<Suspense fallback={<PaneFallback />}>
								<AboutPane />
							</Suspense>
						</div>
					)}
				</div>
			</div>
		</>
	);
}
