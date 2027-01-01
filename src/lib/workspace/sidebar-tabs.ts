import type {
	DockviewApi,
	DockviewGroupPanel,
	DockviewWillDropEvent,
	DockviewWillShowOverlayLocationEvent,
	GroupviewPanelState,
	IDockviewPanel,
	SerializedDockview,
} from "dockview-react";
import { createStore } from "zustand/vanilla";
import { commands, type Json } from "@/generated/bindings";
import { isAgentDockPath } from "@/lib/agent/agent-dock-path";
import type { AgentSessionRef } from "@/lib/agent/session-ref";
import {
	basenameOf,
	matchesVault,
	normalizePath,
	toVaultRelative,
} from "@/lib/core/path";
import {
	chromeLayoutStore,
	deriveEffectiveShell,
	getCachedWorkspaceLayout,
	getTransientOverlays,
	patchWorkspaceLayout,
	registerLayoutFlush,
	setBottomAgentView,
} from "@/lib/layout";
import { isPaperNoteDocPath } from "@/lib/paper/children";
import {
	openReviewBrowserUrl,
	openReviewDiscussionHref,
	openReviewTabForum,
} from "@/lib/paper/external-links";
import { libraryStore } from "@/lib/paper/library-store";
import { notesPathForPaper } from "@/lib/paper/paths";
import { cancelPdfNavigationForTab } from "@/lib/pdf/pending-pdf-page";
import { callCommandResult } from "@/lib/platform/ipc";
import { isWorkspaceWindowLabel } from "@/lib/platform/window-label";
import { layout, setLayoutMode, uiStore } from "@/lib/shell/ui-store";
import { paperDirFromPath } from "@/lib/vault/paper-folders";
import { joinVaultPath } from "@/lib/vault/path";
import { isFreshWindow } from "@/lib/vault/session";
import {
	getVaultPath,
	vaultLoadGeneration,
	vaultStore,
} from "@/lib/vault/store";
import {
	type SidebarBrowserTarget,
	sidebarBrowserUrl,
	supportsSidebarBrowser,
} from "@/lib/web-view/sidebar-browser-url";
import { isCrossDockTransfer } from "@/lib/workspace/dock-transfer-registry";
import {
	isMainPaperNote,
	paperNotesDir,
	rememberPaperNote,
} from "@/lib/workspace/paper-notes";
import {
	comparisonDirectionBetween,
	type PdfComparisonDirection,
	pdfComparisonDirection,
	settlePdfComparisons,
} from "@/lib/workspace/pdf-comparison-layout";
import {
	hasUnsavedChanges,
	needsSave,
	prepareLeave,
} from "@/lib/workspace/prepare-leave";
import { patchSidebarDocument } from "@/lib/workspace/sidebar-documents";
import {
	type SidebarFileData,
	type SidebarFileTarget,
	sidebarVaultRelative,
} from "@/lib/workspace/sidebar-files";
import { currentWindowLabel } from "@/lib/workspace/store";
import { extractTabsFromLayout } from "@/lib/workspace/tabs";
import { createViewId } from "@/lib/workspace/tabs/model";
import { paperNotePaneTitle } from "@/lib/workspace/tabs/notes-split";

export type SidebarAgentTarget = {
	kind: "agent";
	scopeId: string | null;
	sessionRef?: AgentSessionRef;
	agentId?: string;
};
/** Vault file browser: left preview, right tree. */
export type SidebarFilesTarget = { kind: "files" };
export type SidebarFilesFocusRequest = { relPath: string; nonce: number };
/** Vault knowledge graph (Markdown wikilinks + paper citations). */
export type SidebarGraphTarget = { kind: "graph" };
/** Embedded shell. `cwd` is only the starting directory, never a session id:
 *  restoring the rail respawns the shell instead of replaying its buffer. */
export type SidebarTerminalTarget = { kind: "terminal"; cwd?: string | null };
/** Antigravity-style 4-tab Swarm monitor hosted in the collapsible right rail. */
export type SidebarSwarmTarget = { kind: "swarm"; swarmId: string };
export type SidebarTarget =
	| SidebarAgentTarget
	| SidebarFileTarget
	| SidebarBrowserTarget
	| SidebarFilesTarget
	| SidebarGraphTarget
	| SidebarTerminalTarget
	| SidebarSwarmTarget;
export type SidebarPanelTarget =
	| SidebarTarget
	| { kind: "launcher"; notesPath?: string | null; focusSearch?: boolean };
type SidebarTab = { viewId: string; target: SidebarTarget };
type SidebarSnapshot = {
	tabs: SidebarTab[];
	activeViewId: string | null;
	lastAgentViewId?: string;
	layout?: SerializedDockview;
};

export type SidebarPanelParams = {
	target: SidebarPanelTarget;
	/** An explicit jump within an open forum. Never replay on restore or polling. */
	browserNavigation?: { url: string };
	file?: SidebarFileData;
	/** Canonical notes path for a paper-note target, not for other paper files. */
	paperNotes?: string | null;
};

export function sidebarExtraNotePath(
	vaultPath: string,
	{ target, paperNotes }: SidebarPanelParams,
): string | null {
	if (!vaultPath || target.kind !== "notes" || !paperNotes) return null;
	return isMainPaperNote(basenameOf(target.vaultRelPath))
		? null
		: joinVaultPath(vaultPath, target.vaultRelPath);
}

type OpenOptions = {
	replace?: string;
	canOpen?: () => boolean;
	file?: SidebarFileData;
	onOpen?: (viewId: string) => void;
};

export const DEFAULT_SIDEBAR_AGENT = { kind: "agent", scopeId: null } as const;

export const sidebarChatState = createStore<{
	scopeId: string | null;
	sessionId: string;
}>(() => ({ scopeId: null, sessionId: "draft" }));

export const sidebarSwarmState = createStore<{
	swarmId: string | null;
}>(() => ({ swarmId: null }));

export const sidebarFilesFocusState = createStore<{
	request: SidebarFilesFocusRequest | null;
}>(() => ({ request: null }));

let sidebarFilesFocusNonce = 0;

export function focusSidebarFilesPath(relPath: string): void {
	const normalized = normalizePath(relPath);
	if (!normalized) return;
	sidebarFilesFocusState.setState({
		request: { relPath: normalized, nonce: ++sidebarFilesFocusNonce },
	});
}

export function clearSidebarFilesFocus(nonce: number): void {
	if (sidebarFilesFocusState.getState().request?.nonce === nonce) {
		sidebarFilesFocusState.setState({ request: null });
	}
}

type DockOptions = {
	title: (target: SidebarPanelTarget) => string;
	restoreTarget?: (target: SidebarTarget) => Promise<SidebarTarget | null>;
};

export function restrictSidebarTabDrop(
	event: DockviewWillDropEvent | DockviewWillShowOverlayLocationEvent,
) {
	const source = event.getData();
	// The main workspace may hand a panel to the rail; the drop handler builds
	// the rail tab. Internal rail tabs may split, merge, or reorder anywhere.
	if (isCrossDockTransfer(source, "sidebar")) return;
	if (source?.panelId && source.viewId === event.api.id) return;
	event.preventDefault();
}

function targetOf(panel: IDockviewPanel): SidebarPanelTarget {
	return (panel.params as { target: SidebarPanelTarget }).target;
}

function sameTarget(left: SidebarPanelTarget, right: SidebarPanelTarget) {
	if (left.kind === "launcher" || right.kind === "launcher") return false;
	// Every "new terminal" click opens its own shell, like VS Code.
	if (left.kind === "terminal" || right.kind === "terminal") return false;
	if (left.kind === "agent" || right.kind === "agent") {
		return (
			left.kind === "agent" &&
			right.kind === "agent" &&
			left.scopeId === right.scopeId
		);
	}
	if (left.kind === "browser" || right.kind === "browser") {
		if (left.kind !== "browser" || right.kind !== "browser") return false;
		if (!left.url || !right.url) return false;
		return (
			left.url === right.url ||
			openReviewBrowserUrl(left.url) === openReviewBrowserUrl(right.url)
		);
	}
	if (left.kind === "files" || right.kind === "files") {
		return left.kind === "files" && right.kind === "files";
	}
	if (left.kind === "graph" || right.kind === "graph") {
		return left.kind === "graph" && right.kind === "graph";
	}
	if (left.kind === "swarm" || right.kind === "swarm") {
		return (
			left.kind === "swarm" &&
			right.kind === "swarm" &&
			left.swarmId === right.swarmId
		);
	}
	return (
		left.kind === right.kind &&
		left.vaultRelPath === right.vaultRelPath &&
		left.pane === right.pane &&
		(left.pane !== "translation" ||
			(right.pane === "translation" &&
				left.sourceViewId === right.sourceViewId))
	);
}

// Match the case-sensitive identity used by sidebar targets and the paper catalog.
function remapSidebarPathUnder(path: string, from: string, to: string): string {
	const current = normalizePath(path);
	const source = normalizePath(from);
	const destination = normalizePath(to);
	if (current === source) return destination;
	return current.startsWith(`${source}/`)
		? `${destination}${current.slice(source.length)}`
		: path;
}

type SerializedGridNode = {
	type?: unknown;
	data?: unknown;
	size?: number;
	visible?: boolean;
};

function pruneSidebarGridNode(
	node: unknown,
	keep: ReadonlySet<string>,
): SerializedGridNode | null {
	if (!node || typeof node !== "object") return null;
	const current = node as SerializedGridNode;
	if (current.type === "leaf") {
		const data =
			current.data && typeof current.data === "object"
				? (current.data as Record<string, unknown>)
				: {};
		const views = Array.isArray(data.views)
			? data.views.filter(
					(view): view is string => typeof view === "string" && keep.has(view),
				)
			: [];
		if (!views.length) return null;
		return {
			...current,
			data: {
				...data,
				views,
				activeView:
					typeof data.activeView === "string" && views.includes(data.activeView)
						? data.activeView
						: views[0],
			},
		};
	}
	if (current.type !== "branch" || !Array.isArray(current.data)) return null;
	const children = current.data
		.map((child) => pruneSidebarGridNode(child, keep))
		.filter((child): child is SerializedGridNode => child !== null);
	if (!children.length) return null;
	if (children.length === 1 && children[0].type === "leaf") {
		const child = children[0];
		return {
			...child,
			size: current.size ?? child.size,
			visible: current.visible ?? child.visible,
		};
	}
	return { ...current, data: children };
}

function collectSidebarGridGroups(
	node: SerializedGridNode,
	groups: Set<string>,
): void {
	if (node.type === "leaf") {
		const data =
			node.data && typeof node.data === "object"
				? (node.data as Record<string, unknown>)
				: {};
		if (typeof data.id === "string") groups.add(data.id);
		return;
	}
	if (node.type === "branch" && Array.isArray(node.data)) {
		for (const child of node.data) collectSidebarGridGroups(child, groups);
	}
}

/**
 * Keep only live rail tabs in a Dockview layout. Launchers and rejected
 * restore targets disappear with their groups; panel params are rebuilt from
 * the hydrated target so file bytes and page titles never enter storage.
 */
function sidebarLayoutSnapshot(
	layout: unknown,
	targets: ReadonlyMap<string, SidebarTarget>,
	presentation: (
		target: SidebarTarget,
		savedTitle: unknown,
	) => Pick<GroupviewPanelState, "title" | "params">,
): SerializedDockview | null {
	if (!layout || typeof layout !== "object" || !targets.size) return null;
	const raw = layout as Partial<SerializedDockview>;
	if (!raw.grid || typeof raw.grid !== "object" || !raw.panels) return null;
	const keep = new Set(targets.keys());
	const root = pruneSidebarGridNode(raw.grid.root, keep);
	if (!root) return null;
	const branchRoot: SerializedGridNode =
		root.type === "branch"
			? root
			: { type: "branch", data: [root], size: root.size ?? 100 };
	const panels: Record<string, GroupviewPanelState> = {};
	const rawPanels = raw.panels as Record<string, unknown>;
	for (const [panelId, target] of targets) {
		const saved =
			rawPanels[panelId] && typeof rawPanels[panelId] === "object"
				? (rawPanels[panelId] as Record<string, unknown>)
				: {};
		panels[panelId] = {
			...saved,
			id: panelId,
			contentComponent: target.kind,
			...presentation(target, saved.title),
		};
	}
	const groups = new Set<string>();
	collectSidebarGridGroups(branchRoot, groups);
	const activeGroup =
		typeof raw.activeGroup === "string" && groups.has(raw.activeGroup)
			? raw.activeGroup
			: [...groups][0];
	return {
		grid: { ...raw.grid, root: branchRoot } as SerializedDockview["grid"],
		panels,
		...(activeGroup ? { activeGroup } : {}),
	} as SerializedDockview;
}

function isSidebarTarget(target: SidebarTarget | undefined): boolean {
	switch (target?.kind) {
		case "agent":
			return (
				(target.scopeId === null || typeof target.scopeId === "string") &&
				(!target.sessionRef ||
					(typeof target.sessionRef.providerSessionId === "string" &&
						typeof target.sessionRef.agentId === "string" &&
						typeof target.sessionRef.id === "string"))
			);
		case "pdf":
			return (
				typeof target.vaultRelPath === "string" &&
				(target.pane === undefined ||
					(target.pane === "translation" &&
						typeof target.sourceViewId === "string"))
			);
		case "notes":
		case "html":
		case "image":
		case "text":
			return typeof target.vaultRelPath === "string";
		case "files":
		case "graph":
			return true;
		case "swarm":
			return (
				typeof target.swarmId === "string" && target.swarmId.trim().length > 0
			);
		case "terminal":
			return (
				target.cwd === undefined ||
				target.cwd === null ||
				typeof target.cwd === "string"
			);
		case "browser":
			return (
				target.url === null ||
				(typeof target.url === "string" &&
					/^https?:\/\//i.test(target.url) &&
					sidebarBrowserUrl(target.url) !== null)
			);
		default:
			return false;
	}
}

/**
 * Agent scopes the main workspace already hosts. A crash between the two
 * snapshot writes can leave the same conversation in both layouts; the main
 * panel is the long-lived one, so the rail skips it.
 */
function agentScopesHostedByMain(vaultPath: string): Set<string | null> {
	const snap = getCachedWorkspaceLayout(vaultPath, {
		label: currentWindowLabel(),
		fresh: isFreshWindow(),
	});
	const hosted = new Set<string | null>();
	if (!snap?.mainDock) return hosted;
	for (const tab of extractTabsFromLayout(snap.mainDock).tabs) {
		if (isAgentDockPath(tab.path)) hosted.add(tab.agentScopeId ?? null);
	}
	return hosted;
}

function readSnapshot(vaultPath: string): SidebarSnapshot | null {
	const snap = getCachedWorkspaceLayout(vaultPath, {
		label: currentWindowLabel(),
		fresh: isFreshWindow(),
	});
	const saved = snap?.sidebarDock as
		| Partial<SidebarSnapshot>
		| null
		| undefined;
	if (!saved || typeof saved !== "object" || !Array.isArray(saved.tabs)) {
		return null;
	}
	return {
		tabs: saved.tabs.filter(
			(tab): tab is SidebarTab =>
				typeof tab?.viewId === "string" && isSidebarTarget(tab.target),
		),
		activeViewId:
			typeof saved.activeViewId === "string" ? saved.activeViewId : null,
		...(typeof saved.lastAgentViewId === "string"
			? { lastAgentViewId: saved.lastAgentViewId }
			: {}),
		...(saved.layout && typeof saved.layout === "object"
			? { layout: saved.layout }
			: {}),
	};
}

type SidebarDock = ReturnType<typeof createSidebarDock>;
let dock: SidebarDock | null = null;
let pending: ((dock: SidebarDock) => void)[] = [];

function setExpanded(expanded: boolean) {
	setLayoutMode("custom");
	layout()?.setRightCollapsed(!expanded, true);
}

function createSidebarDock(
	api: DockviewApi,
	vaultPath: string,
	options: DockOptions,
) {
	let disposed = false;
	let ready = false;
	let savedJson: string | null = null;
	const current = () => !disposed && matchesVault(getVaultPath(), vaultPath);
	const panels = () => api.panels;
	let folders = vaultStore.getState().paperFolders;
	let papers = libraryStore.getState().paperMetaByRelPath;
	const presentation = (target: SidebarPanelTarget) => {
		if (target.kind !== "notes") return { title: options.title(target) };
		const path = joinVaultPath(vaultPath, target.vaultRelPath);
		// Require a tree-confirmed paper before exposing note-only actions.
		const paper = folders.length ? paperDirFromPath(path, folders) : null;
		const name = basenameOf(target.vaultRelPath);
		if (paper && isPaperNoteDocPath(path, paper)) {
			const paperNotes = notesPathForPaper(paper);
			// Keep explicit case variants of NOTES.md as ordinary sidebar files.
			if (
				!isMainPaperNote(name) ||
				normalizePath(path) === normalizePath(paperNotes)
			) {
				const meta = papers.get(toVaultRelative(vaultPath, paper));
				return {
					paperNotes,
					title: paperNotePaneTitle(path, paperNotes, meta ?? null),
				};
			}
		}
		return { paperNotes: null, title: name };
	};
	const relayout = (width: number) => {
		if (!ready || !current() || width <= 0 || api.height <= 0) return false;
		api.layout(width, api.height, true);
		return true;
	};
	// Blank pages keep their last address for recovery, but cannot display it.
	const blankBrowsers = new WeakSet<IDockviewPanel>();
	const find = (target: SidebarPanelTarget) =>
		panels().find(
			(panel) =>
				!blankBrowsers.has(panel) && sameTarget(targetOf(panel), target),
		);
	// Reuse a forum only on explicit discussion opens. Restoring a saved layout
	// must keep distinct tabs, even for posts on the same paper.
	const findPost = (target: SidebarPanelTarget) => {
		if (target.kind !== "browser" || !target.url) return;
		const forum = openReviewTabForum(target.url);
		if (!forum) return;
		const url = openReviewBrowserUrl(target.url);
		if (openReviewDiscussionHref(url) !== url) return;
		let match: IDockviewPanel | undefined;
		for (const panel of panels()) {
			const tab = targetOf(panel);
			if (
				tab.kind !== "browser" ||
				blankBrowsers.has(panel) ||
				openReviewTabForum(tab.url) !== forum
			)
				continue;
			if (sameTarget(tab, target)) {
				match = panel;
				break;
			}
			if (!match || api.activePanel === panel) match = panel;
		}
		return match && { panel: match, forum, url };
	};
	const openingPosts = new WeakMap<
		IDockviewPanel,
		ReturnType<typeof findPost>
	>();
	// Prefer an open discussion over a pending sign-in. Never collapse
	// the two views when restoring a saved layout.
	const findSignIn = (target: SidebarPanelTarget) => {
		if (target.kind !== "browser" || !target.url) return;
		const requested = openReviewBrowserUrl(target.url);
		const forum = openReviewTabForum(target.url);
		return panels().find((panel) => {
			const tab = targetOf(panel);
			if (tab.kind !== "browser" || !tab.url || blankBrowsers.has(panel))
				return false;
			const destination = openReviewBrowserUrl(tab.url, "match");
			// A different note of the same paper still needs the same verification.
			// Reveal the pending form without navigating it or opening another one.
			return (
				destination === requested ||
				(forum &&
					!openReviewTabForum(tab.url) &&
					openReviewTabForum(destination) === forum)
			);
		});
	};
	const translationFor = (sourceViewId: string) =>
		panels().find((panel) => {
			const target = targetOf(panel);
			return (
				target.kind === "pdf" &&
				target.pane === "translation" &&
				target.sourceViewId === sourceViewId
			);
		});
	/** Show the active source's translation without moving focus to the rail. */
	const syncTranslationForSource = (panel: IDockviewPanel) => {
		const target = targetOf(panel);
		if (target.kind !== "pdf" || target.pane) return;
		const translation = translationFor(panel.id);
		if (!translation) return;
		const group = translation.api.group;
		if (group === panel.api.group || group.activePanel?.id === translation.id) {
			return;
		}
		group.model.openPanel(translation, { skipSetGroupActive: true });
	};
	/** Bring the translation's canonical paper back in the source column. */
	const syncSourceForTranslation = (panel: IDockviewPanel) => {
		const target = targetOf(panel);
		if (target.kind !== "pdf" || target.pane !== "translation") return;
		const source = api.getPanel(target.sourceViewId);
		if (!source) return;
		const group = source.api.group;
		if (group === panel.api.group || group.activePanel?.id === source.id) {
			return;
		}
		group.model.openPanel(source, { skipSetGroupActive: true });
	};
	/**
	 * Existing comparison column/row beside `source`. Reusing it keeps the
	 * second comparison from splitting a third pane out of the paper column.
	 */
	const comparisonGroup = (
		source: IDockviewPanel,
		direction: PdfComparisonDirection,
	): DockviewGroupPanel | null => {
		const sourceGroup = source.api.group;
		const { grid } = api.toJSON();
		for (const panel of panels()) {
			const target = targetOf(panel);
			if (target.kind !== "pdf" || target.pane !== "translation") continue;
			if (panel.api.group === sourceGroup) continue;
			if (
				comparisonDirectionBetween(grid, sourceGroup.id, panel.api.group.id) ===
				direction
			) {
				return panel.api.group;
			}
		}
		return null;
	};
	/** Source paper column of the translation pane filling `group`. */
	const sourceGroupFor = (group: DockviewGroupPanel | undefined) => {
		for (const panel of group?.panels ?? []) {
			const target = targetOf(panel);
			if (target.kind !== "pdf" || target.pane !== "translation") continue;
			const source = api.getPanel(target.sourceViewId);
			if (source && source.api.group !== group) return source.api.group;
		}
		return group;
	};
	const add = (
		target: SidebarPanelTarget,
		viewId = createViewId(),
		placement?: { group?: DockviewGroupPanel; index?: number },
		file?: SidebarFileData,
		splitFrom?: IDockviewPanel,
	) => {
		const requestedGroup = placement?.group ?? api.activeGroup ?? api.groups[0];
		// A source PDF opened while the translation pane is active belongs in
		// the paper column, so its own comparison can split from the right side.
		const group =
			target.kind === "pdf" && !target.pane
				? (sourceGroupFor(requestedGroup) ?? requestedGroup)
				: requestedGroup;
		const position = splitFrom
			? {
					referencePanel: splitFrom,
					direction: pdfComparisonDirection(splitFrom.api.group.api.width),
				}
			: group && {
					referenceGroup: group,
					direction: "within" as const,
					index: placement?.index,
				};
		const { title, paperNotes } = presentation(target);
		return api.addPanel({
			id: viewId,
			component: target.kind,
			params: { target, file, paperNotes } satisfies SidebarPanelParams,
			title,
			renderer: "always",
			position,
		});
	};
	const save = () => {
		if (!ready || !current() || uiStore.getState().immersiveReading) return;
		const tabs = panels().flatMap((panel): SidebarTab[] => {
			const target = targetOf(panel);
			return target.kind === "launcher" ? [] : [{ viewId: panel.id, target }];
		});
		const targetById = new Map(
			tabs.map((tab) => [tab.viewId, tab.target] as const),
		);
		const serializedLayout = sidebarLayoutSnapshot(
			api.toJSON(),
			targetById,
			(target, savedTitle) => ({
				title:
					target.kind === "notes" && typeof savedTitle === "string"
						? savedTitle
						: options.title(target),
				params: { target },
			}),
		);
		const activeViewId = api.activePanel?.id ?? null;
		const lastAgentViewId = tabs.find(
			({ target }) =>
				target.kind === "agent" &&
				target.scopeId === sidebarChatState.getState().scopeId,
		)?.viewId;
		const snapshot: SidebarSnapshot = {
			tabs,
			activeViewId: tabs.some((tab) => tab.viewId === activeViewId)
				? activeViewId
				: null,
			lastAgentViewId,
			...(serializedLayout ? { layout: serializedLayout } : {}),
		};
		const json = JSON.stringify(snapshot);
		if (savedJson === json) return;
		savedJson = json;
		patchWorkspaceLayout(
			vaultPath,
			{ sidebarDock: snapshot as unknown as Json },
			{ label: currentWindowLabel(), fresh: isFreshWindow() },
		);
	};
	const syncActive = () => {
		if (!ready || !current()) return;
		const activePanel = api.activePanel;
		const active = activePanel && targetOf(activePanel);
		const nextSwarmId = active?.kind === "swarm" ? active.swarmId : null;
		if (sidebarSwarmState.getState().swarmId !== nextSwarmId) {
			sidebarSwarmState.setState({ swarmId: nextSwarmId });
		}
		if (active?.kind === "agent") {
			const sessionId = active.sessionRef?.id ?? "draft";
			const state = sidebarChatState.getState();
			if (state.scopeId !== active.scopeId || state.sessionId !== sessionId)
				sidebarChatState.setState({ scopeId: active.scopeId, sessionId });
		} else if (
			!panels().some((panel) => {
				const target = targetOf(panel);
				return (
					target.kind === "agent" &&
					target.scopeId === sidebarChatState.getState().scopeId
				);
			})
		) {
			const recent = panels()
				.map(targetOf)
				.reverse()
				.find((target) => target.kind === "agent");
			if (recent || sidebarChatState.getState().scopeId !== null) {
				sidebarChatState.setState({
					scopeId: recent?.scopeId ?? null,
					sessionId: recent?.sessionRef?.id ?? "draft",
				});
			}
		}
		if (activePanel) {
			syncTranslationForSource(activePanel);
			syncSourceForTranslation(activePanel);
		}
		save();
	};
	const refreshPaperNotes = () => {
		if (!ready || !current()) return;
		for (const panel of panels()) {
			const params = panel.params as SidebarPanelParams;
			if (params.target.kind !== "notes") continue;
			const { title, paperNotes } = presentation(params.target);
			if (params.paperNotes !== paperNotes)
				panel.api.updateParameters({ paperNotes });
			if (panel.api.title !== title) panel.api.setTitle(title);
			patchSidebarDocument(panel.id, { title, notesPath: paperNotes });
		}
		save();
	};
	const subscriptions = [
		vaultStore.subscribe((state, previous) => {
			if (state.paperFolders === previous.paperFolders) return;
			folders = state.paperFolders;
			refreshPaperNotes();
		}),
		libraryStore.subscribe((state, previous) => {
			if (state.paperMetaByRelPath === previous.paperMetaByRelPath) return;
			papers = state.paperMetaByRelPath;
			refreshPaperNotes();
		}),
		api.onDidLayoutChange(syncActive),
		api.onDidMovePanel(save),
		api.onDidActivePanelChange(syncActive),
		api.onWillShowOverlay(restrictSidebarTabDrop),
		api.onWillDrop(restrictSidebarTabDrop),
		api.onDidRemovePanel((panel) => {
			if (getTransientOverlays().bottomAgent?.viewId === panel.id)
				setBottomAgentView(null);
			cancelPdfNavigationForTab(panel.id);
			if (ready && current()) translationFor(panel.id)?.api.close();
		}),
		registerLayoutFlush(save),
	];
	const restore = async () => {
		const generation = vaultLoadGeneration();
		const saved = readSnapshot(vaultPath);
		const restored = await Promise.all(
			(saved?.tabs ?? []).map(async (tab) => ({
				viewId: tab.viewId,
				target: options.restoreTarget
					? await options.restoreTarget(tab.target)
					: tab.target,
			})),
		);
		if (!current()) return;
		if (vaultLoadGeneration() !== generation) return restore();
		const hostedAgentScopes = agentScopesHostedByMain(vaultPath);
		const tabs: SidebarTab[] = [];
		for (const { viewId, target } of restored) {
			if (!target) continue;
			if (target.kind === "agent" && hostedAgentScopes.has(target.scopeId)) {
				continue;
			}
			tabs.push({ viewId, target });
		}
		const targetById = new Map(
			tabs.map((tab) => [tab.viewId, tab.target] as const),
		);
		for (const { viewId, target } of tabs) {
			if (target.kind !== "pdf" || target.pane !== "translation") continue;
			const source = targetById.get(target.sourceViewId);
			if (
				source?.kind !== "pdf" ||
				source.pane ||
				source.vaultRelPath !== target.vaultRelPath
			) {
				targetById.delete(viewId);
			}
		}
		const restoredLayoutSnapshot = saved?.layout
			? sidebarLayoutSnapshot(saved.layout, targetById, (target) => {
					const { title, paperNotes } = presentation(target);
					return { title, params: { target, paperNotes } };
				})
			: null;
		let restoredLayout = false;
		if (restoredLayoutSnapshot) {
			try {
				api.fromJSON(restoredLayoutSnapshot);
				restoredLayout = true;
			} catch {
				api.clear();
			}
		}
		if (!restoredLayout) {
			for (const [viewId, target] of targetById) {
				if (target.kind === "pdf" && target.pane === "translation") continue;
				if (!api.getPanel(viewId) && !find(target)) add(target, viewId);
			}
			for (const [viewId, target] of targetById) {
				if (target.kind !== "pdf" || target.pane !== "translation") continue;
				const source = api.getPanel(target.sourceViewId);
				if (source && !translationFor(source.id))
					add(target, viewId, undefined, undefined, source);
			}
		}
		if (!panels().length)
			add(saved ? { kind: "launcher" } : DEFAULT_SIDEBAR_AGENT);
		const active =
			(saved?.activeViewId && api.getPanel(saved.activeViewId)) || panels()[0];
		active?.api.setActive();
		const lastAgent = saved?.lastAgentViewId
			? api.getPanel(saved.lastAgentViewId)
			: undefined;
		const target = lastAgent && targetOf(lastAgent);
		sidebarChatState.setState({
			scopeId: target?.kind === "agent" ? target.scopeId : null,
			sessionId:
				target?.kind === "agent" ? (target.sessionRef?.id ?? "draft") : "draft",
		});
		// Right rail visibility is exclusively owned by chromeLayoutStore.
		ready = true;
		syncActive();
	};
	return {
		vaultPath,
		restore,
		get ready() {
			return ready;
		},
		toggle() {
			const viewport = typeof window !== "undefined" ? window.innerWidth : 1280;
			const wasOpen = deriveEffectiveShell(
				chromeLayoutStore.getState().chrome,
				getTransientOverlays(),
				viewport,
			).rightOpen;
			const expanded = !wasOpen;
			if (ready && expanded && !panels().length) add({ kind: "launcher" });
			setExpanded(expanded);
		},
		agents() {
			return panels()
				.map(targetOf)
				.filter(
					(target): target is SidebarAgentTarget => target.kind === "agent",
				);
		},
		remapPaths(fromAbs: string, toAbs: string, fromRel: string, toRel: string) {
			if (!ready || !current()) return;
			// The move is already committed, but the tree and catalog are refreshed
			// afterwards. Resolve titles and ownership against the moved paths now.
			folders = folders.map((path) =>
				remapSidebarPathUnder(path, fromAbs, toAbs),
			);
			papers = new Map(
				[...papers].map(([path, meta]) => [
					remapSidebarPathUnder(path, fromRel, toRel),
					meta,
				]),
			);
			for (const panel of panels()) {
				const target = targetOf(panel);
				if (!("vaultRelPath" in target)) continue;
				const vaultRelPath = remapSidebarPathUnder(
					target.vaultRelPath,
					fromRel,
					toRel,
				);
				if (vaultRelPath === target.vaultRelPath) continue;
				const next = { ...target, vaultRelPath };
				const { title, paperNotes } = presentation(next);
				panel.api.updateParameters({
					target: next,
					file: undefined,
					paperNotes,
				});
				if (panel.api.title !== title) panel.api.setTitle(title);
				patchSidebarDocument(panel.id, {
					path: joinVaultPath(vaultPath, vaultRelPath),
					title,
					...(paperNotes !== undefined ? { notesPath: paperNotes } : {}),
					// A local HTML grant is scoped to its old path.
					...(target.kind === "html" ? { loaded: false } : {}),
				});
			}
			save();
		},
		/** Swap a rail notes tab to another note of the same paper, in place. */
		async switchNote(viewId: string, notePath: string) {
			if (!ready || !current()) return;
			const panel = api.getPanel(viewId);
			if (!panel) return;
			const target = targetOf(panel);
			if (target.kind !== "notes") return;
			const vaultRelPath = sidebarVaultRelative(vaultPath, notePath);
			if (!vaultRelPath || vaultRelPath === target.vaultRelPath) return;
			const next = { kind: "notes", vaultRelPath } satisfies SidebarFileTarget;
			const { title, paperNotes } = presentation(next);
			if (!paperNotes) return;
			const opened = find(next);
			if (opened && opened.id !== panel.id) {
				opened.api.setActive();
				return;
			}
			// The panel keeps its id, so flush the note it shows before swapping
			// the document underneath it.
			if (needsSave([viewId])) {
				if (
					!(await prepareLeave({ reason: "replace-view", viewIds: [viewId] }))
				)
					return;
				if (!current() || hasUnsavedChanges([viewId])) return;
			}
			const after = api.getPanel(viewId);
			if (!after || targetOf(after) !== target) return;
			after.api.updateParameters({ target: next, file: undefined, paperNotes });
			if (after.api.title !== title) after.api.setTitle(title);
			patchSidebarDocument(after.id, {
				path: joinVaultPath(vaultPath, vaultRelPath),
				title,
				notesPath: paperNotes,
				// The panel loader re-reads by path and bumps the editor keys.
				loaded: false,
				markdownDirty: false,
				notesDirty: false,
			});
			// The rail and the main notes column share one "last opened" record.
			rememberPaperNote(
				paperNotesDir(paperNotes),
				joinVaultPath(vaultPath, vaultRelPath),
			);
			save();
		},
		updateAgent(viewId: string, target: SidebarAgentTarget) {
			const panel = api.getPanel(viewId);
			if (!panel) return;
			panel.api.updateParameters({ target });
			panel.api.setTitle(options.title(target));
			if (sidebarChatState.getState().scopeId === target.scopeId) {
				sidebarChatState.setState({
					sessionId: target.sessionRef?.id ?? "draft",
				});
			}
			save();
		},
		updateBrowser(viewId: string, url: string, title: string) {
			const panel = api.getPanel(viewId);
			if (!panel) return;
			const target = targetOf(panel);
			if (target.kind !== "browser") return;
			if (!url) {
				blankBrowsers.add(panel);
				return;
			}
			blankBrowsers.delete(panel);
			if (target.url !== url)
				panel.api.updateParameters({
					target: { kind: "browser", url } satisfies SidebarBrowserTarget,
				});
			if (panel.api.title !== title) panel.api.setTitle(title);
			save();
		},
		hasPanel(viewId: string) {
			return Boolean(api.getPanel(viewId));
		},
		panelTarget(viewId: string) {
			const panel = api.getPanel(viewId);
			return panel ? targetOf(panel) : undefined;
		},
		translationFor,
		openTranslation(viewId: string, pdfBytes: ArrayBuffer) {
			if (!ready || !current()) return;
			const source = api.getPanel(viewId);
			if (!source) return;
			const target = targetOf(source);
			if (target.kind !== "pdf" || target.pane) return;
			const direction = pdfComparisonDirection(source.api.group.api.width);
			const otherDirection = direction === "right" ? "below" : "right";
			const companion =
				comparisonGroup(source, direction) ??
				comparisonGroup(source, otherDirection);
			const translation =
				translationFor(viewId) ??
				add(
					{ ...target, kind: "pdf", pane: "translation", sourceViewId: viewId },
					undefined,
					companion ? { group: companion } : undefined,
					{ pdfBytes },
					companion ? undefined : source,
				);
			translation.api.setActive();
			save();
		},
		/**
		 * Drop a panel because its content now lives in the main workspace.
		 * When that empties the rail, collapse it instead of leaving an empty
		 * column; the launcher is parked for the next expansion.
		 */
		removeForTransfer(viewId: string) {
			const panel = api.getPanel(viewId);
			if (!panel) return;
			panel.api.close();
			if (!panels().length) {
				setExpanded(false);
				add({ kind: "launcher" });
			}
			save();
		},
		activeViewId() {
			return api.activePanel?.id;
		},
		/**
		 * Force the rail's Dockview to the width it is about to animate to. The
		 * rail pins its content while the panel width slides, so Dockview only
		 * sees one size change; handing it the final size up front keeps the
		 * panels laid out at that width from the first frame.
		 */
		relayout,
		settleComparisons(width: number) {
			const companions = panels().filter((panel) => {
				const target = targetOf(panel);
				return target.kind === "pdf" && target.pane === "translation";
			});
			if (!companions.length || !relayout(width) || api.hasMaximizedGroup())
				return;
			settlePdfComparisons(api, (panelId) => {
				const panel = api.getPanel(panelId);
				if (!panel) return null;
				const target = targetOf(panel);
				return target.kind === "pdf" && target.pane === "translation"
					? target.sourceViewId
					: null;
			});
		},
		cycleTab(delta: -1 | 1) {
			const tabs = panels();
			if (tabs.length < 2) return;
			const index = tabs.findIndex((panel) => panel.id === api.activePanel?.id);
			const next =
				index < 0
					? delta > 0
						? 0
						: tabs.length - 1
					: (index + delta + tabs.length) % tabs.length;
			tabs[next].api.setActive();
		},
		async openOrActivate(
			target: SidebarPanelTarget,
			{ replace, file, onOpen, canOpen }: OpenOptions,
		) {
			let post = findPost(target);
			if (post && supportsSidebarBrowser()) {
				// Hidden tabs are not polled. The site may have redirected to a
				// sign-in form or another page since the last visible frame.
				const { panel, forum } = post;
				openingPosts.set(panel, post);
				const live = await callCommandResult(() =>
					commands.sidebarBrowserCommand(panel.id, { kind: "read" }),
				);
				if (
					openingPosts.get(panel) !== post ||
					!current() ||
					api.getPanel(panel.id) !== panel ||
					(canOpen && !canOpen())
				)
					return;
				openingPosts.delete(panel);
				if (live.status === "error") post = undefined;
				else if (live.data && openReviewTabForum(live.data.url) !== forum) {
					this.updateBrowser(panel.id, live.data.url, live.data.title);
					post = undefined;
				}
			}
			if (post) {
				const tab = targetOf(post.panel);
				post.panel.api.updateParameters({
					target: sameTarget(tab, target) ? tab : target,
					browserNavigation: { url: post.url },
				} satisfies SidebarPanelParams);
			}
			const replaced = replace ? api.getPanel(replace) : undefined;
			const existing = post?.panel ?? find(target) ?? findSignIn(target);
			const replacedGroup = replaced?.api.group;
			const panel =
				existing ??
				add(
					target,
					undefined,
					replacedGroup
						? {
								group: replacedGroup,
								index: replacedGroup.panels.indexOf(replaced),
							}
						: undefined,
					file,
				);
			if (
				replaced &&
				replaced !== panel &&
				targetOf(replaced).kind === "launcher"
			) {
				api.removePanel(replaced);
			}
			panel.api.setActive();
			if (
				!uiStore.getState().rightSidebarOpen &&
				getTransientOverlays().bottomAgent?.viewId !== panel.id
			)
				setExpanded(true);
			onOpen?.(panel.id);
			save();
			return panel.id;
		},
		close(viewId: string) {
			// The launcher currently occupies the rail slot of a live bottom chat.
			if (viewId === getTransientOverlays().bottomAgent?.viewId) {
				setExpanded(false);
				return;
			}
			const panel = api.getPanel(viewId);
			if (!panel) return;
			const target = targetOf(panel);
			if (panels().length === (translationFor(viewId) ? 2 : 1))
				setExpanded(false);
			panel.api.close();
			if (target.kind === "pdf" && target.pane === "translation")
				api.getPanel(target.sourceViewId)?.api.setActive();
			save();
		},
		dispose() {
			disposed = true;
			setBottomAgentView(null);
			if (sidebarSwarmState.getState().swarmId !== null) {
				sidebarSwarmState.setState({ swarmId: null });
			}
			for (const panel of panels()) cancelPdfNavigationForTab(panel.id);
			for (const subscription of subscriptions) {
				if (typeof subscription === "function") subscription();
				else subscription.dispose();
			}
		},
	};
}

export function connectSidebarDock(
	api: DockviewApi,
	vaultPath: string,
	options: DockOptions,
) {
	const next = createSidebarDock(api, vaultPath, options);
	dock = next;
	void next.restore().then(() => {
		if (dock !== next || !next.ready) return;
		const intents = pending;
		pending = [];
		for (const intent of intents) intent(next);
	});
	return () => {
		next.dispose();
		if (dock === next) dock = null;
	};
}

/** Lay the rail's Dockview out at the width its slide will settle on. */
export function relayoutSidebarDock(width: number) {
	dock?.relayout(width);
}

export function settleSidebarComparisons(width: number) {
	dock?.settleComparisons(width);
}

export function sidebarAgentTargets(): SidebarAgentTarget[] {
	return dock?.agents() ?? [];
}

export function remapSidebarPaths(
	fromAbs: string,
	toAbs: string,
	fromRel: string,
	toRel: string,
): void {
	dock?.remapPaths(fromAbs, toAbs, fromRel, toRel);
}

export function updateSidebarAgentTarget(
	viewId: string,
	target: SidebarAgentTarget,
) {
	dock?.updateAgent(viewId, target);
}

export function updateSidebarBrowser(
	viewId: string,
	url: string,
	title: string,
) {
	dock?.updateBrowser(viewId, url, title);
}

export function sidebarPanelTarget(
	viewId: string,
): SidebarPanelTarget | undefined {
	return dock?.panelTarget(viewId);
}

export function sidebarTranslationOpen(viewId: string): boolean {
	return Boolean(dock?.translationFor(viewId));
}

export function openSidebarTranslation(
	viewId: string,
	pdfBytes: ArrayBuffer,
): void {
	dock?.openTranslation(viewId, pdfBytes);
}

export function closeSidebarTranslation(viewId: string): void {
	const companion = dock?.translationFor(viewId);
	if (companion) dock?.close(companion.id);
}

/** Remove a rail panel whose content the main workspace now hosts. */
export function removeSidebarViewForTransfer(viewId: string): void {
	dock?.removeForTransfer(viewId);
}

export function activeSidebarViewId(): string | undefined {
	return dock?.activeViewId();
}

/** A workspace can queue a target before its dock connects. Popouts never mount one. */
export function canOpenSidebarTab(): boolean {
	const vaultPath = getVaultPath();
	return (
		!!vaultPath &&
		isWorkspaceWindowLabel(currentWindowLabel()) &&
		!uiStore.getState().immersiveReading &&
		(!dock || matchesVault(vaultPath, dock.vaultPath))
	);
}

export function cycleSidebarTab(delta: -1 | 1): void {
	dock?.cycleTab(delta);
}

export function openOrActivateSidebarTarget(
	target: SidebarPanelTarget,
	options: OpenOptions = {},
): Promise<string | undefined> {
	const vaultPath = getVaultPath();
	const { canOpen = () => true } = options;
	if (!vaultPath || !canOpen()) return Promise.resolve(undefined);
	if (dock?.ready && matchesVault(vaultPath, dock.vaultPath)) {
		return dock.openOrActivate(target, options);
	}
	const generation = vaultLoadGeneration();
	return new Promise((resolve) => {
		pending.push((next) =>
			resolve(
				matchesVault(vaultPath, next.vaultPath) &&
					vaultLoadGeneration() === generation &&
					canOpen()
					? next.openOrActivate(target, options)
					: undefined,
			),
		);
	});
}

/** Show another note of the same paper in one rail notes tab, in place. */
export async function switchSidebarPaperNote(
	viewId: string,
	notePath: string,
): Promise<void> {
	await dock?.switchNote(viewId, notePath);
}

export async function closeSidebarTab(viewId: string) {
	const current = dock;
	if (!current) return;
	if (needsSave([viewId])) {
		const target = current.panelTarget(viewId);
		const generation = vaultLoadGeneration();
		if (
			!target ||
			!(await prepareLeave({ reason: "close-view", viewIds: [viewId] })) ||
			dock !== current ||
			generation !== vaultLoadGeneration() ||
			hasUnsavedChanges([viewId]) ||
			current.panelTarget(viewId) !== target
		)
			return;
	}
	current.close(viewId);
}

export function toggleSidebarTabs() {
	const vaultPath = getVaultPath();
	if (uiStore.getState().immersiveReading || !vaultPath) return;
	if (dock?.vaultPath === vaultPath) {
		dock.toggle();
		return;
	}
	const viewport = typeof window !== "undefined" ? window.innerWidth : 1280;
	const wasOpen = deriveEffectiveShell(
		chromeLayoutStore.getState().chrome,
		getTransientOverlays(),
		viewport,
	).rightOpen;
	setExpanded(!wasOpen);
}
