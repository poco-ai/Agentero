/**
 * Zustand store managing Agentero Swarm Mode state, chat-session bindings,
 * right-side Swarm panel state, live member streams, and shared Tauri event
 * subscriptions.
 */

import type { UnlistenFn } from "@tauri-apps/api/event";
import { createStore, useStore } from "zustand";
import {
	deleteSwarm,
	getSwarm,
	interruptSwarm,
	killSwarmMember,
	listenAgentStreamForSwarm,
	listenAgentToolForSwarm,
	listenSwarmPost,
	listenSwarmStream,
	listenSwarmUpdated,
	listSwarms,
	type RawSwarmAgentStreamPayload,
	type RawSwarmAgentToolPayload,
	sendSwarmMessage,
	startSwarm,
	stopSwarm,
} from "@/lib/agent/swarm-api";
import {
	isActiveSwarmStatus,
	parseSwarmSessionId,
	type SwarmMemberLiveTool,
	type SwarmMemberStreamState,
	type SwarmPostEvent,
	type SwarmSnapshot,
	type SwarmStartRequest,
	type SwarmStreamEvent,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";
import { errorMessage } from "@/lib/core/notify";
import { readJsonStorage, writeJsonStorage } from "@/lib/core/storage";
import { isTauri } from "@/lib/core/tauri";

export type SwarmSidePaneTab = "overview" | "board" | "members" | "graph";
export type SwarmGraphMode = "hive" | "mentions";

export const SWARM_SESSION_LINKS_STORAGE_KEY =
	"agentero.swarm-session-links.v1";

export type SwarmState = {
	swarms: Record<string, SwarmSnapshot>;
	swarmOrder: string[];
	activeSwarmId: string | null;
	swarmIdBySession: Record<string, string>;
	sidePaneOpen: boolean;
	sidePaneTab: SwarmSidePaneTab;
	selectedMemberName: string | null;
	streams: Record<string, SwarmMemberStreamState>;
	hydrated: boolean;
	loading: boolean;
	starting: boolean;
	sending: boolean;
	mutating: boolean;
	error: string | null;

	// Async IPC actions
	hydrate: () => Promise<SwarmSnapshot[]>;
	refreshSwarm: (swarmId: string) => Promise<SwarmSnapshot | null>;
	startSwarm: (request: SwarmStartRequest) => Promise<SwarmSnapshot>;
	sendMessage: (
		swarmId: string,
		content: string,
		target?: string | null,
	) => Promise<SwarmSnapshot>;
	killMember: (swarmId: string, memberName: string) => Promise<SwarmSnapshot>;
	interruptSwarm: (swarmId: string) => Promise<SwarmSnapshot>;
	stopSwarm: (swarmId: string) => Promise<SwarmSnapshot>;
	deleteSwarm: (swarmId: string) => Promise<boolean>;

	// Session binding & side-pane UI actions
	bindSessionSwarm: (sessionKey: string, swarmId: string) => void;
	unbindSessionSwarm: (sessionKey: string) => void;
	openSidePane: (swarmId?: string | null, tab?: SwarmSidePaneTab) => void;
	closeSidePane: () => void;
	toggleSidePane: (swarmId?: string | null) => void;
	setSidePaneTab: (tab: SwarmSidePaneTab) => void;
	selectMember: (memberName: string | null) => void;
	clearError: () => void;

	// Event / snapshot reducers (also invoked directly in unit tests)
	applySwarmSnapshot: (snapshot: SwarmSnapshot) => void;
	applySwarmPost: (event: SwarmPostEvent) => void;
	applySwarmStream: (event: SwarmStreamEvent) => void;
	applyAgentStreamEvent: (payload: RawSwarmAgentStreamPayload) => void;
	applyAgentToolEvent: (payload: RawSwarmAgentToolPayload) => void;
};

function readPersistedSessionLinks(): Record<string, string> {
	const raw = readJsonStorage<unknown>(SWARM_SESSION_LINKS_STORAGE_KEY, {});
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const clean: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (
			typeof k === "string" &&
			k.trim() &&
			typeof v === "string" &&
			v.trim()
		) {
			clean[k] = v;
		}
	}
	return clean;
}

function persistSessionLinks(links: Record<string, string>): void {
	writeJsonStorage(SWARM_SESSION_LINKS_STORAGE_KEY, links);
}

function sortSwarmIds(swarms: Record<string, SwarmSnapshot>): string[] {
	return Object.values(swarms)
		.sort((a, b) => {
			const updatedDiff =
				Date.parse(b.updatedAt || b.createdAt || "0") -
				Date.parse(a.updatedAt || a.createdAt || "0");
			if (Number.isFinite(updatedDiff) && updatedDiff !== 0) return updatedDiff;
			return b.swarmId.localeCompare(a.swarmId);
		})
		.map((s) => s.swarmId);
}

function defaultMemberName(snapshot: SwarmSnapshot | undefined): string | null {
	if (!snapshot || snapshot.members.length === 0) return null;
	return (
		snapshot.members.find((m) => m.isCoordinator)?.name ??
		snapshot.members[0]?.name ??
		null
	);
}

function isRunningToolStatus(status: string | null | undefined): boolean {
	if (!status) return true;
	const normalized = status.toLowerCase();
	return (
		normalized === "pending" ||
		normalized === "in_progress" ||
		normalized === "running" ||
		normalized === "started"
	);
}

function upsertLiveTool(
	existing: SwarmMemberLiveTool[],
	incoming: SwarmMemberLiveTool,
): SwarmMemberLiveTool[] {
	const index = existing.findIndex((tool) => tool.id === incoming.id);
	if (index === -1) {
		// Keep the list bounded to recent tool calls per turn.
		return [...existing.slice(-49), incoming];
	}
	const next = existing.slice();
	next[index] = {
		...existing[index],
		title: incoming.title || existing[index].title,
		kind: incoming.kind ?? existing[index].kind,
		status: incoming.status || existing[index].status,
		updatedAt: incoming.updatedAt,
	};
	return next;
}

function activeToolTitleFromTools(tools: SwarmMemberLiveTool[]): string | null {
	for (let i = tools.length - 1; i >= 0; i -= 1) {
		const tool = tools[i];
		if (isRunningToolStatus(tool.status) && tool.title) {
			return tool.title;
		}
	}
	return null;
}

function initialDataState(includePersistedLinks = true) {
	return {
		swarms: {} as Record<string, SwarmSnapshot>,
		swarmOrder: [] as string[],
		activeSwarmId: null as string | null,
		swarmIdBySession: includePersistedLinks ? readPersistedSessionLinks() : {},
		sidePaneOpen: false,
		sidePaneTab: "overview" as SwarmSidePaneTab,
		selectedMemberName: null as string | null,
		streams: {} as Record<string, SwarmMemberStreamState>,
		hydrated: false,
		loading: false,
		starting: false,
		sending: false,
		mutating: false,
		error: null as string | null,
	};
}

export const swarmStore = createStore<SwarmState>((set, get) => ({
	...initialDataState(true),

	hydrate: async () => {
		if (!isTauri()) {
			set({ hydrated: true, loading: false });
			return [];
		}
		set({ loading: true, error: null });
		try {
			const list = await listSwarms();
			set((prev) => {
				const swarms: Record<string, SwarmSnapshot> = {};
				for (const item of list) {
					swarms[item.swarmId] = item;
				}
				const swarmOrder = sortSwarmIds(swarms);
				const stillValid =
					prev.activeSwarmId && swarms[prev.activeSwarmId]
						? prev.activeSwarmId
						: null;
				const preferredActive =
					stillValid ??
					swarmOrder.find((id) => isActiveSwarmStatus(swarms[id].status)) ??
					swarmOrder[0] ??
					null;
				const activeSnapshot = preferredActive
					? swarms[preferredActive]
					: undefined;
				const memberStillValid =
					prev.selectedMemberName &&
					activeSnapshot?.members.some(
						(m) => m.name === prev.selectedMemberName,
					);
				return {
					swarms,
					swarmOrder,
					activeSwarmId: preferredActive,
					selectedMemberName: memberStillValid
						? prev.selectedMemberName
						: defaultMemberName(activeSnapshot),
					loading: false,
					hydrated: true,
				};
			});
			return list;
		} catch (err) {
			const message = errorMessage(err, "Failed to load swarms");
			set({ loading: false, hydrated: true, error: message });
			throw err;
		}
	},

	refreshSwarm: async (swarmId) => {
		if (!isTauri()) return null;
		try {
			const snapshot = await getSwarm(swarmId);
			get().applySwarmSnapshot(snapshot);
			return snapshot;
		} catch (err) {
			set({ error: errorMessage(err, "Failed to load swarm") });
			return null;
		}
	},

	startSwarm: async (request) => {
		set({ starting: true, error: null });
		try {
			const snapshot = await startSwarm(request);
			set((prev) => {
				const swarms = { ...prev.swarms, [snapshot.swarmId]: snapshot };
				return {
					swarms,
					swarmOrder: sortSwarmIds(swarms),
					activeSwarmId: snapshot.swarmId,
					selectedMemberName: defaultMemberName(snapshot),
					starting: false,
				};
			});
			return snapshot;
		} catch (err) {
			const message = errorMessage(err, "Failed to start swarm");
			set({ starting: false, error: message });
			throw err;
		}
	},

	sendMessage: async (swarmId, content, target) => {
		set({ sending: true, error: null });
		try {
			const snapshot = await sendSwarmMessage({
				swarmId,
				target: target ?? null,
				content,
			});
			get().applySwarmSnapshot(snapshot);
			set({ sending: false });
			return snapshot;
		} catch (err) {
			const message = errorMessage(err, "Failed to send swarm message");
			set({ sending: false, error: message });
			throw err;
		}
	},

	killMember: async (swarmId, memberName) => {
		set({ mutating: true, error: null });
		try {
			const snapshot = await killSwarmMember(swarmId, memberName);
			get().applySwarmSnapshot(snapshot);
			set({ mutating: false });
			return snapshot;
		} catch (err) {
			const message = errorMessage(err, "Failed to kill worker");
			set({ mutating: false, error: message });
			throw err;
		}
	},

	interruptSwarm: async (swarmId) => {
		set({ mutating: true, error: null });
		try {
			const snapshot = await interruptSwarm(swarmId);
			get().applySwarmSnapshot(snapshot);
			set({ mutating: false });
			return snapshot;
		} catch (err) {
			const message = errorMessage(err, "Failed to interrupt swarm");
			set({ mutating: false, error: message });
			throw err;
		}
	},

	stopSwarm: async (swarmId) => {
		set({ mutating: true, error: null });
		try {
			const snapshot = await stopSwarm(swarmId);
			get().applySwarmSnapshot(snapshot);
			set({ mutating: false });
			return snapshot;
		} catch (err) {
			const message = errorMessage(err, "Failed to stop swarm");
			set({ mutating: false, error: message });
			throw err;
		}
	},

	deleteSwarm: async (swarmId) => {
		set({ mutating: true, error: null });
		try {
			const removed = await deleteSwarm(swarmId);
			set((prev) => {
				const swarms = { ...prev.swarms };
				delete swarms[swarmId];
				const swarmOrder = sortSwarmIds(swarms);
				const streams: Record<string, SwarmMemberStreamState> = {};
				const prefix = `${swarmId}::`;
				for (const [k, v] of Object.entries(prev.streams)) {
					if (!k.startsWith(prefix)) streams[k] = v;
				}
				let linksChanged = false;
				const nextLinks: Record<string, string> = {};
				for (const [sessionKey, linkedId] of Object.entries(
					prev.swarmIdBySession,
				)) {
					if (linkedId === swarmId) {
						linksChanged = true;
					} else {
						nextLinks[sessionKey] = linkedId;
					}
				}
				if (linksChanged) {
					persistSessionLinks(nextLinks);
				}
				const wasActive = prev.activeSwarmId === swarmId;
				const nextActiveId = wasActive
					? (swarmOrder[0] ?? null)
					: prev.activeSwarmId;
				const nextSnapshot = nextActiveId ? swarms[nextActiveId] : undefined;
				return {
					swarms,
					swarmOrder,
					streams,
					swarmIdBySession: linksChanged ? nextLinks : prev.swarmIdBySession,
					activeSwarmId: nextActiveId,
					selectedMemberName: wasActive
						? defaultMemberName(nextSnapshot)
						: prev.selectedMemberName,
					sidePaneOpen: wasActive ? false : prev.sidePaneOpen,
					mutating: false,
				};
			});
			return removed;
		} catch (err) {
			const message = errorMessage(err, "Failed to delete swarm");
			set({ mutating: false, error: message });
			throw err;
		}
	},

	bindSessionSwarm: (sessionKey, swarmId) => {
		const trimmedKey = sessionKey.trim();
		const trimmedSwarm = swarmId.trim();
		if (!trimmedKey || !trimmedSwarm) return;
		set((prev) => {
			if (prev.swarmIdBySession[trimmedKey] === trimmedSwarm) return prev;
			const nextLinks = {
				...prev.swarmIdBySession,
				[trimmedKey]: trimmedSwarm,
			};
			persistSessionLinks(nextLinks);
			return { swarmIdBySession: nextLinks };
		});
	},

	unbindSessionSwarm: (sessionKey) => {
		const trimmedKey = sessionKey.trim();
		if (!trimmedKey) return;
		set((prev) => {
			if (!(trimmedKey in prev.swarmIdBySession)) return prev;
			const nextLinks = { ...prev.swarmIdBySession };
			delete nextLinks[trimmedKey];
			persistSessionLinks(nextLinks);
			return { swarmIdBySession: nextLinks };
		});
	},

	openSidePane: (swarmId, tab) => {
		set((prev) => {
			const resolvedId = swarmId ?? prev.activeSwarmId;
			const switching =
				resolvedId !== null && resolvedId !== prev.activeSwarmId;
			const snapshot = resolvedId ? prev.swarms[resolvedId] : undefined;
			const memberValid =
				!switching &&
				prev.selectedMemberName &&
				snapshot?.members.some((m) => m.name === prev.selectedMemberName);
			return {
				sidePaneOpen: true,
				activeSwarmId: resolvedId,
				sidePaneTab: tab ?? prev.sidePaneTab,
				selectedMemberName: memberValid
					? prev.selectedMemberName
					: defaultMemberName(snapshot),
			};
		});
	},

	closeSidePane: () => set({ sidePaneOpen: false }),

	toggleSidePane: (swarmId) => {
		set((prev) => {
			const targetId = swarmId ?? prev.activeSwarmId;
			const isSameSwarm = !swarmId || swarmId === prev.activeSwarmId;
			if (prev.sidePaneOpen && isSameSwarm) {
				return { sidePaneOpen: false };
			}
			const snapshot = targetId ? prev.swarms[targetId] : undefined;
			const memberValid =
				isSameSwarm &&
				prev.selectedMemberName &&
				snapshot?.members.some((m) => m.name === prev.selectedMemberName);
			return {
				sidePaneOpen: true,
				activeSwarmId: targetId,
				selectedMemberName: memberValid
					? prev.selectedMemberName
					: defaultMemberName(snapshot),
			};
		});
	},

	setSidePaneTab: (tab) => set({ sidePaneTab: tab }),

	selectMember: (memberName) => set({ selectedMemberName: memberName }),

	clearError: () => set({ error: null }),

	applySwarmSnapshot: (snapshot) => {
		set((prev) => {
			const swarms = { ...prev.swarms, [snapshot.swarmId]: snapshot };
			const swarmOrder = sortSwarmIds(swarms);
			const activeSwarmId = prev.activeSwarmId ?? snapshot.swarmId;
			const isActive = activeSwarmId === snapshot.swarmId;
			let selectedMemberName = prev.selectedMemberName;
			if (isActive) {
				const stillExists =
					selectedMemberName &&
					snapshot.members.some((m) => m.name === selectedMemberName);
				if (!stillExists) {
					selectedMemberName = defaultMemberName(snapshot);
				}
			}
			return {
				swarms,
				swarmOrder,
				activeSwarmId,
				selectedMemberName,
			};
		});
	},

	applySwarmPost: (event) => {
		set((prev) => {
			const existing = prev.swarms[event.swarmId];
			if (!existing) return prev;
			const alreadyHas = existing.posts.some((p) => p.id === event.post.id);
			const posts = alreadyHas
				? existing.posts.map((p) => (p.id === event.post.id ? event.post : p))
				: [...existing.posts, event.post].sort((a, b) => a.id - b.id);
			const updated: SwarmSnapshot = {
				...existing,
				posts,
				updatedAt: event.post.createdAt || existing.updatedAt,
			};
			const swarms = { ...prev.swarms, [event.swarmId]: updated };
			return {
				swarms,
				swarmOrder: sortSwarmIds(swarms),
			};
		});
	},

	applySwarmStream: (event) => {
		if (!event.swarmId || !event.memberName) return;
		const key = swarmMemberStreamKey(event.swarmId, event.memberName);
		const now = Date.now();
		set((prev) => {
			const current = prev.streams[key];
			const sameTurn =
				current &&
				(!event.sessionId ||
					!current.sessionId ||
					current.sessionId === event.sessionId);
			const base: SwarmMemberStreamState = sameTurn
				? current
				: {
						sessionId: event.sessionId,
						text: "",
						reasoning: "",
						tools: [],
						activeToolTitle: null,
						updatedAt: now,
					};

			const kind = (event.kind || "message").toLowerCase();
			let text = base.text;
			let reasoning = base.reasoning;
			let tools = base.tools;
			let activeToolTitle = base.activeToolTitle;

			if (kind === "thought" || kind === "reasoning") {
				if (event.delta) reasoning += event.delta;
			} else if (kind === "tool" || event.toolTitle) {
				const title = (event.toolTitle || event.delta || "").trim();
				const status = event.toolStatus || "in_progress";
				if (title) {
					tools = upsertLiveTool(tools, {
						id: `${event.sessionId || "turn"}:${title}`,
						title,
						status,
						updatedAt: now,
					});
					activeToolTitle = activeToolTitleFromTools(tools);
				}
			} else if (event.delta) {
				text += event.delta;
			}

			return {
				streams: {
					...prev.streams,
					[key]: {
						sessionId: event.sessionId || base.sessionId,
						text,
						reasoning,
						tools,
						activeToolTitle,
						updatedAt: now,
					},
				},
			};
		});
	},

	applyAgentStreamEvent: (payload) => {
		const parsed = parseSwarmSessionId(payload.sessionId);
		if (!parsed) return;
		const delta = payload.chunk ?? payload.delta ?? "";
		if (!delta) return;
		get().applySwarmStream({
			swarmId: parsed.swarmId,
			memberName: parsed.memberName,
			sessionId: payload.sessionId,
			kind: payload.kind ?? "message",
			delta,
		});
	},

	applyAgentToolEvent: (payload) => {
		const parsed = parseSwarmSessionId(payload.sessionId);
		if (!parsed) return;
		const key = swarmMemberStreamKey(parsed.swarmId, parsed.memberName);
		const now = Date.now();
		set((prev) => {
			const current = prev.streams[key];
			const sameTurn = current && current.sessionId === payload.sessionId;
			const base: SwarmMemberStreamState = sameTurn
				? current
				: {
						sessionId: payload.sessionId,
						text: "",
						reasoning: "",
						tools: [],
						activeToolTitle: null,
						updatedAt: now,
					};
			const toolId =
				payload.toolCallId ??
				payload.toolId ??
				`${payload.sessionId}:${payload.title ?? "tool"}`;
			const tools = upsertLiveTool(base.tools, {
				id: toolId,
				title: payload.title?.trim() || payload.kind?.trim() || "Tool",
				kind: payload.kind ?? null,
				status: payload.status ?? "in_progress",
				updatedAt: now,
			});
			return {
				streams: {
					...prev.streams,
					[key]: {
						...base,
						tools,
						activeToolTitle: activeToolTitleFromTools(tools),
						updatedAt: now,
					},
				},
			};
		});
	},
}));

export function useSwarmStore<T>(selector: (state: SwarmState) => T): T {
	return useStore(swarmStore, selector);
}

/** Reset store state (primarily for tests). */
export function resetSwarmStore(options?: {
	includePersistedLinks?: boolean;
}): void {
	swarmStore.setState(
		initialDataState(options?.includePersistedLinks ?? false),
	);
}

// Reference-counted shared Tauri event listeners so multiple mounted views
// never register duplicate listeners and clean up cleanly on last unmount or pagehide.
let listenerRefs = 0;
let listenerGeneration = 0;
let activeUnlistens: UnlistenFn[] = [];
let pagehideBound = false;

function handlePageHide(): void {
	listenerRefs = 0;
	teardownListeners();
}

function teardownListeners(): void {
	listenerGeneration += 1;
	const toDispose = activeUnlistens;
	activeUnlistens = [];
	if (pagehideBound && typeof window !== "undefined") {
		window.removeEventListener("pagehide", handlePageHide);
		pagehideBound = false;
	}
	for (const unlisten of toDispose) {
		try {
			unlisten();
		} catch {
			// Ignore already-closed window teardown errors.
		}
	}
}

async function setupListeners(generation: number): Promise<void> {
	if (!isTauri()) return;
	try {
		const registered = await Promise.all([
			listenSwarmUpdated((event) => {
				if (event?.swarm) swarmStore.getState().applySwarmSnapshot(event.swarm);
			}),
			listenSwarmPost((event) => {
				if (event?.swarmId && event?.post) {
					swarmStore.getState().applySwarmPost(event);
				}
			}),
			listenSwarmStream((event) => {
				if (event?.swarmId && event?.memberName) {
					swarmStore.getState().applySwarmStream(event);
				}
			}),
			listenAgentStreamForSwarm((payload) => {
				if (payload?.sessionId) {
					swarmStore.getState().applyAgentStreamEvent(payload);
				}
			}),
			listenAgentToolForSwarm((payload) => {
				if (payload?.sessionId) {
					swarmStore.getState().applyAgentToolEvent(payload);
				}
			}),
		]);
		if (listenerGeneration !== generation || listenerRefs <= 0) {
			for (const unlisten of registered) unlisten();
			return;
		}
		activeUnlistens = registered;
	} catch {
		// Non-Tauri or window closing; keep store usable offline.
	}
}

/**
 * Subscribe the store to Swarm Tauri events while at least one caller is
 * mounted. Returns a cleanup function suitable for `useEffect`.
 */
export function subscribeSwarmEvents(): () => void {
	listenerRefs += 1;
	if (listenerRefs === 1) {
		if (!pagehideBound && typeof window !== "undefined") {
			window.addEventListener("pagehide", handlePageHide);
			pagehideBound = true;
		}
		const gen = ++listenerGeneration;
		void setupListeners(gen);
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		listenerRefs = Math.max(0, listenerRefs - 1);
		if (listenerRefs === 0) {
			teardownListeners();
		}
	};
}
