import { useZenStore } from "@/hooks/use-app-stores";
/**
 * Agent workspace center: one Dockview tab per open conversation.
 *
 * Zen slots stay mounted behind their tabs (Dockview keeps inactive panels
 * alive), so background turns keep streaming. The left history rail creates
 * and focuses slots; this host mirrors them into Dockview panels. Pinned
 * surfaces (广场 → CCF 截稿) are panels too: the rail opens them here so the
 * conversation stays on screen instead of handing the user back to the
 * workspace.
 */

import "dockview";

import {
	type DockviewApi,
	type DockviewDefaultTab,
	DockviewReact,
	type DockviewReadyEvent,
	type IDockviewHeaderActionsProps,
	type IDockviewPanelProps,
} from "dockview-react";
import { Plus } from "lucide-react";
import {
	type ComponentProps,
	Suspense,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AgentSessionView } from "@/components/agent/zen/agent-session-panel";
import { useZenOpenRows } from "@/components/agent/zen/use-zen-open-rows";
import { PlazaTabView } from "@/components/plaza/plaza-tab-view";
import { PLAZA_SOURCE_ICONS } from "@/components/plaza/source-icons";
import { Button } from "@/components/ui/button";
import { DocumentTab } from "@/components/workspace/document-tab";
import { registerAgentDock } from "@/lib/agent/agent-dock-registry";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import { zenScopeId, zenStore } from "@/lib/agent/zen-store";
import { plazaSourceForPath } from "@/lib/plaza";
import { uiStore } from "@/lib/shell/ui-store";
import { closeAgentWindow } from "@/lib/workspace/agent/agent-window";
import { focusAgentComposer } from "@/lib/workspace/agent/composer-focus";
import {
	AGENT_SURFACE_COMPONENT,
	isAgentSurfacePath,
	openAgentSurfacePanel,
} from "@/lib/workspace/agent-rail-surfaces";
import { agenteroDockTheme } from "@/lib/workspace/dockview-theme";

const COMPONENT_SESSION = "agent-session";

/** Panel content: resolve its slot by id; Dockview keeps it mounted. */
function AgentSessionPanel(props: IDockviewPanelProps<{ slotId: string }>) {
	const slotId = props.params.slotId;
	const active = useZenStore((s) => s.activeSlotId === slotId);
	return <AgentSessionView slotId={slotId} autoFocus={active} />;
}

/** Panel content: a pinned surface rendered natively, no embedded browser. */
function AgentSurfacePanel(props: IDockviewPanelProps<{ path: string }>) {
	const path = props.params.path;
	if (!isAgentSurfacePath(path)) return null;
	return (
		<Suspense fallback={<div className="h-full min-h-0 bg-background" />}>
			<PlazaTabView path={path} active className="bg-background" />
		</Suspense>
	);
}

/** Tab chrome matches document tabs; the title follows session updates. */
function AgentSessionTab({
	api,
	containerApi: _containerApi,
	params: _params,
	onPointerDown,
	onPointerUp,
	onPointerLeave,
	tabLocation: _tabLocation,
	...rest
}: ComponentProps<typeof DockviewDefaultTab>) {
	const { t } = useTranslation("agent");
	const [title, setTitle] = useState(api.title);
	const middleClickRef = useRef(false);

	useEffect(() => {
		const disposable = api.onDidTitleChange((event) => setTitle(event.title));
		return () => disposable.dispose();
	}, [api]);

	// Surface panels own no slot, so they close straight through Dockview.
	const closeTab = () => {
		if (isAgentSurfacePath(api.id)) {
			api.close();
			return;
		}
		zenStore.getState().removeSlot(api.id);
	};

	const surface = isAgentSurfacePath(api.id)
		? plazaSourceForPath(api.id)
		: null;
	const SurfaceIcon = surface ? PLAZA_SOURCE_ICONS[surface.icon] : null;

	return (
		<DocumentTab
			{...rest}
			data-panel-id={api.id}
			title={title}
			icon={SurfaceIcon ? <SurfaceIcon className="size-3.5" /> : undefined}
			closeLabel={t("zen.close")}
			onClose={closeTab}
			onPointerDown={(event) => {
				middleClickRef.current = event.button === 1;
				onPointerDown?.(event);
			}}
			onPointerUp={(event) => {
				if (middleClickRef.current && event.button === 1) {
					closeTab();
				}
				middleClickRef.current = false;
				onPointerUp?.(event);
			}}
			onPointerLeave={(event) => {
				middleClickRef.current = false;
				onPointerLeave?.(event);
			}}
		/>
	);
}

/** Trailing "+" button on each Zen tab strip; inherits the active slot's agent. */
function ZenNewSessionButton({
	activePanel,
	group,
}: IDockviewHeaderActionsProps) {
	const { t } = useTranslation("agent");
	return (
		<div className="flex h-full items-center px-0.5">
			<Button
				type="button"
				variant="ghost"
				size="icon-xs"
				className="rounded-md hover:bg-foreground/10 active:bg-foreground/15 dark:hover:bg-foreground/15 dark:active:bg-foreground/20"
				aria-label={t("zen.newConversation")}
				title={t("zen.newConversation")}
				onClick={() => {
					group.api.setActive();
					const sourceId =
						activePanel?.id && !isAgentSurfacePath(activePanel.id)
							? activePanel.id
							: null;
					const slotId = zenStore.getState().addSlotFromActive(sourceId);
					focusAgentComposer({ scopeId: zenScopeId(slotId) });
				}}
			>
				<Plus className="size-4" aria-hidden />
			</Button>
		</div>
	);
}

const components = {
	[COMPONENT_SESSION]: AgentSessionPanel,
	[AGENT_SURFACE_COMPONENT]: AgentSurfacePanel,
};

export function AgentWorkspace() {
	const { t } = useTranslation("agent");
	const slots = useZenStore((s) => s.slots);
	const activeSlotId = useZenStore((s) => s.activeSlotId);
	const openRows = useZenOpenRows(slots);
	const apiRef = useRef<DockviewApi | null>(null);
	const hostRef = useRef<HTMLDivElement>(null);
	const removingRef = useRef(new Set<string>());
	/** Surface tabs (CCF 截稿) bound to no slot, so the mirror skips them. */
	const [surfacePanelIds, setSurfacePanelIds] = useState<string[]>([]);
	/** Split placement for a slot the mirror effect is about to create. */
	const pendingPlacementRef = useRef(
		new Map<
			string,
			{ direction: "right" | "below"; referencePanelId: string | null }
		>(),
	);

	const titles = useMemo(() => {
		const map = new Map<string, string>();
		for (const slot of slots) {
			const row =
				openRows.find((item) => item.slotId === slot.id && item.activeTab) ??
				openRows.find((item) => item.slotId === slot.id);
			const title =
				displayHistoryTitle(row?.title ?? "", "") || t("zen.untitled");
			map.set(slot.id, title);
		}
		return map;
	}, [slots, openRows, t]);

	// Mirror slot membership into Dockview panels.
	useEffect(() => {
		const api = apiRef.current;
		if (!api) return;
		const live = new Set(slots.map((slot) => slot.id));
		for (const slot of slots) {
			if (api.getPanel(slot.id)) continue;
			const placement = pendingPlacementRef.current.get(slot.id);
			pendingPlacementRef.current.delete(slot.id);
			const reference =
				placement?.referencePanelId && api.getPanel(placement.referencePanelId)
					? placement.referencePanelId
					: null;
			api.addPanel({
				id: slot.id,
				component: COMPONENT_SESSION,
				title: titles.get(slot.id) ?? t("zen.untitled"),
				renderer: "onlyWhenVisible",
				params: { slotId: slot.id },
				...(placement && reference
					? {
							position: {
								direction: placement.direction,
								referencePanel: reference,
							},
						}
					: {}),
			});
		}
		for (const panel of api.panels) {
			if (live.has(panel.id) || isAgentSurfacePath(panel.id)) continue;
			removingRef.current.add(panel.id);
			api.removePanel(panel);
		}
	}, [slots, t, titles]);

	// Closing the last conversation leaves nothing to show, so leave Agent mode
	// instead of parking on an empty workspace. A surface tab is still worth
	// showing on its own.
	useEffect(() => {
		if (
			slots.length === 0 &&
			surfacePanelIds.length === 0 &&
			uiStore.getState().agentWindowOpen
		) {
			closeAgentWindow();
		}
	}, [slots.length, surfacePanelIds.length]);

	// Session title can change after the prompt starts streaming.
	useEffect(() => {
		const api = apiRef.current;
		if (!api) return;
		for (const slot of slots) {
			const panel = api.getPanel(slot.id);
			const title = titles.get(slot.id);
			if (panel && title && panel.api.title !== title) {
				panel.api.setTitle(title);
			}
		}
	}, [slots, titles]);

	// Sidebar activation and tab activation stay in sync.
	useEffect(() => {
		const api = apiRef.current;
		if (!api || !activeSlotId) return;
		if (api.activePanel?.id === activeSlotId) return;
		api.getPanel(activeSlotId)?.api.setActive();
	}, [activeSlotId]);

	const onReady = (event: DockviewReadyEvent) => {
		const api = event.api;
		apiRef.current = api;
		if (slots.length) {
			for (const slot of slots) {
				api.addPanel({
					id: slot.id,
					component: COMPONENT_SESSION,
					title: titles.get(slot.id) ?? t("zen.untitled"),
					renderer: "onlyWhenVisible",
					params: { slotId: slot.id },
				});
			}
			if (activeSlotId) api.getPanel(activeSlotId)?.api.setActive();
		}
		const disposables = [
			api.onDidActivePanelChange((change) => {
				const id = change.panel?.id;
				// Surface tabs have no slot to activate; the conversation keeps focus.
				if (id && !isAgentSurfacePath(id)) zenStore.getState().activateSlot(id);
			}),
			api.onDidRemovePanel((panel) => {
				if (isAgentSurfacePath(panel.id)) {
					setSurfacePanelIds((prev) => prev.filter((id) => id !== panel.id));
					return;
				}
				if (removingRef.current.delete(panel.id)) return;
				zenStore.getState().removeSlot(panel.id);
			}),
		];
		const host = hostRef.current;
		if (host) {
			// Dockview defers its ResizeObserver by a frame, behind the shell rail's animation.
			const resize = () => {
				const { width, height } = host.getBoundingClientRect();
				const w = Math.round(width);
				const h = Math.round(height);
				if (w > 0 && h > 0 && (api.width !== w || api.height !== h)) {
					api.layout(w, h);
				}
			};
			const observer = new ResizeObserver(resize);
			observer.observe(host);
			const grid = host.querySelector(".dv-grid-view");
			if (grid) observer.observe(grid);
			resize();
			disposables.push({ dispose: () => observer.disconnect() });
		}
		registerAgentDock({
			openSurface: (path) => {
				if (!openAgentSurfacePanel(api, path)) return;
				setSurfacePanelIds((prev) =>
					prev.includes(path) ? prev : [...prev, path],
				);
			},
			focusSlot: (slotId) => {
				api.getPanel(slotId)?.api.setActive();
			},
			closeActive: () => {
				const panel = api.activePanel;
				if (!panel) return false;
				if (isAgentSurfacePath(panel.id)) {
					panel.api.close();
					return true;
				}
				zenStore.getState().removeSlot(panel.id);
				return true;
			},
			splitActive: (direction) => {
				// A split under a maximized group would land in a hidden group.
				if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
				const reference = api.activePanel?.id ?? null;
				const source = reference
					? zenStore.getState().slots.find((slot) => slot.id === reference)
					: undefined;
				// Every conversation owns its own slot store, so the split gets a
				// fresh session (same Agent as the pane being split) rather than a
				// second mount of the conversation already on screen.
				const slotId = zenStore.getState().addSlot(
					source
						? {
								agentId: source.agent.id,
								agentName: source.agent.name,
								agentTemplate: source.agent.template,
								vaultPath: source.vaultPath ?? null,
							}
						: undefined,
				);
				// The mirror effect owns panel creation; hand it the split target so
				// the fresh session opens in its own group instead of joining the
				// reference conversation's tab strip.
				pendingPlacementRef.current.set(slotId, {
					direction,
					referencePanelId: reference,
				});
			},
			cycleActive: (delta) => {
				const panel = api.activePanel;
				if (api.panels.length < 2 || !panel) return;
				const index = api.panels.indexOf(panel);
				const next =
					api.panels[(index + delta + api.panels.length) % api.panels.length];
				next?.api.setActive();
			},
			cycleGroupTab: (delta) => {
				const group = api.activeGroup;
				const panel = group?.activePanel;
				if (!group || group.panels.length < 2 || !panel) return;
				const index = group.panels.indexOf(panel);
				const next =
					group.panels[
						(index + delta + group.panels.length) % group.panels.length
					];
				next?.api.setActive();
			},
		});
		disposablesRef.current = disposables;
	};

	const disposablesRef = useRef<{ dispose: () => void }[]>([]);

	useEffect(
		() => () => {
			for (const disposable of disposablesRef.current) disposable.dispose();
			disposablesRef.current = [];
			apiRef.current = null;
			registerAgentDock(null);
		},
		[],
	);

	return (
		<div className="relative h-full min-h-0 w-full">
			<div
				ref={hostRef}
				className="agentero-dockview agentero-dock-global h-full min-h-0 w-full"
				data-agent-workspace
			>
				<DockviewReact
					className="h-full w-full"
					theme={agenteroDockTheme}
					components={components}
					defaultTabComponent={AgentSessionTab}
					leftHeaderActionsComponent={ZenNewSessionButton}
					disableAutoResizing
					disableFloatingGroups
					dndStrategy="pointer"
					dndEdges={{ size: { value: 24, type: "pixels" } }}
					keyboardNavigation
					onReady={onReady}
				/>
			</div>
		</div>
	);
}
