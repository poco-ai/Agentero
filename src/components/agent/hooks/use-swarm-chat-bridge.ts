/**
 * Bridges an `AgentPanel` conversation to its bound Swarm in `swarmStore`:
 * - Subscribes to Swarm Tauri events & hydrates snapshots once
 * - Resolves `boundSwarm` for the active chat session (`activeTabId` / `providerSessionId`)
 * - Handles `/swarm` and `/swarm <goal>` slash commands directly from the composer
 * - Routes follow-up messages to the active/waiting Swarm Orchestrator
 * - Mirrors Orchestrator replies, summaries, user-facing system/error notices,
 *   and live streaming output into the active chat transcript
 * - Claims window-targeted Swarm permission requests whenever `SwarmSidePane` is closed
 */

import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { events } from "@/generated/bindings";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import { useUiStore } from "@/hooks/use-app-stores";
import { agentRolesStore } from "@/lib/agent/agent-roles";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import {
	isChatOnlyAgentTemplate,
	listAgents,
	loadModelPref,
	type PermissionRequest,
} from "@/lib/agent/api";
import type { AgentPart, ChatLine, ToolUiState } from "@/lib/agent/chat-state";
import { hasTranscriptChips } from "@/lib/agent/composer-inline-tokens";
import { claimInteractiveRequest } from "@/lib/agent/interactive-claims";
import {
	normalizeVaultKey,
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import {
	subscribeSwarmEvents,
	swarmStore,
	useSwarmStore,
} from "@/lib/agent/swarm-store";
import {
	isActiveSwarmStatus,
	isSwarmMemberActive,
	parseSwarmSessionId,
	rolePresetToSwarmHint,
	type SwarmMemberStreamState,
	type SwarmPost,
	type SwarmSnapshot,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";
import { nextLineId } from "@/lib/pdf-visual/ids";
import { isTauri } from "@/lib/platform/tauri";
import { listenEventSafe } from "@/lib/platform/tauri-events";
import { loadSettings } from "@/lib/settings";
import { errorMessage, notifyError } from "@/lib/shell/notify";
import {
	openOrActivateSidebarTarget,
	sidebarSwarmState,
	toggleSidebarTabs,
} from "@/lib/shell/sidebar-tabs";
import { uiStore } from "@/lib/shell/ui-store";

type PermissionMode = "auto" | "ask" | "restricted";

const SWARM_CONTROL_BLOCK_RE =
	/<swarm-(title|add|post|kill|done)\b[^>]*>[\s\S]*?<\/swarm-\1>/gi;
const SWARM_SELF_CLOSING_RE = /<swarm-kill\b[^>]*\/>/gi;
const SWARM_OPEN_TAIL_RE =
	/<swarm-(?:title|add|post|kill|done)(?:\b[\s\S]*)?$/i;
const SYSTEM_ERROR_RE = /\b(failed|error|exceeded|stalled)\b/i;

/** Strip completed or partially-streamed `<swarm-*>` control blocks for clean chat mirroring. */
export function stripSwarmControlMarkup(raw: string): string {
	if (!raw) return "";
	return raw
		.replace(SWARM_CONTROL_BLOCK_RE, "")
		.replace(SWARM_SELF_CLOSING_RE, "")
		.replace(SWARM_OPEN_TAIL_RE, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function normalizeToolStatus(
	status: string | null | undefined,
): ToolUiState["status"] {
	const value = (status ?? "").toLowerCase();
	if (value === "completed" || value === "done" || value === "success") {
		return "completed";
	}
	if (value === "failed" || value === "error") {
		return "failed";
	}
	if (value === "pending") {
		return "pending";
	}
	return "in_progress";
}

function normalizePermissionMode(raw: unknown): PermissionMode {
	if (raw === "auto" || raw === "ask" || raw === "restricted") return raw;
	return "auto";
}

function shouldMirrorPostToChat(post: SwarmPost): boolean {
	if (post.from === "coordinator") {
		return post.to.includes("user") || post.kind === "summary";
	}
	return post.kind === "system" && post.to.includes("user");
}

function buildMirroredPostLine(
	swarmId: string,
	post: SwarmPost,
): ChatLine | null {
	const content = post.content.trim();
	if (!content) return null;
	const id = `swarm-post:${swarmId}:${post.id}`;
	if (post.from === "coordinator") {
		return {
			id,
			kind: "agent",
			parts: [{ type: "text", id: `${id}:text`, text: content }],
			streaming: false,
		};
	}
	return {
		id,
		kind: SYSTEM_ERROR_RE.test(content) ? "error" : "system",
		text: content,
	};
}

function buildMirroredLiveLine(
	swarm: SwarmSnapshot,
	stream: SwarmMemberStreamState | undefined,
): ChatLine | null {
	const coordinator = swarm.members.find((member) => member.isCoordinator);
	if (!coordinator || !isSwarmMemberActive(coordinator.status)) return null;
	const sessionId = stream?.sessionId || coordinator.sessionId || "turn";
	const id = `swarm-live:${swarm.swarmId}:${sessionId}`;
	const parts: AgentPart[] = [];
	if (stream?.reasoning.trim()) {
		parts.push({
			type: "reasoning",
			id: `${id}:reasoning`,
			text: stream.reasoning,
		});
	}
	if (stream?.tools.length) {
		for (const tool of stream.tools) {
			parts.push({
				type: "tool",
				id: `${id}:tool:${tool.id}`,
				tool: {
					id: tool.id,
					title: tool.title,
					kind: tool.kind || "tool",
					status: normalizeToolStatus(tool.status),
				},
			});
		}
	}
	const cleanedText = stripSwarmControlMarkup(stream?.text ?? "");
	if (cleanedText) {
		parts.push({
			type: "text",
			id: `${id}:text`,
			text: cleanedText,
		});
	}
	return {
		id,
		kind: "agent",
		parts,
		streaming: true,
	};
}

function agentPartsEqual(a: AgentPart[], b: AgentPart[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		const left = a[i];
		const right = b[i];
		if (left.type !== right.type || left.id !== right.id) return false;
		if (left.type === "text" && right.type === "text") {
			if (left.text !== right.text) return false;
		} else if (left.type === "reasoning" && right.type === "reasoning") {
			if (left.text !== right.text) return false;
		} else if (left.type === "tool" && right.type === "tool") {
			if (
				left.tool.id !== right.tool.id ||
				left.tool.title !== right.tool.title ||
				left.tool.kind !== right.tool.kind ||
				left.tool.status !== right.tool.status
			) {
				return false;
			}
		} else if (left.type === "plan" && right.type === "plan") {
			if (left.entries.length !== right.entries.length) return false;
		}
	}
	return true;
}

function chatLinesEqual(a: ChatLine, b: ChatLine): boolean {
	if (a === b) return true;
	if (a.id !== b.id || a.kind !== b.kind) return false;
	if (a.kind === "agent" && b.kind === "agent") {
		return (
			Boolean(a.streaming) === Boolean(b.streaming) &&
			agentPartsEqual(a.parts, b.parts)
		);
	}
	if (a.kind === "error" && b.kind === "error") return a.text === b.text;
	if (a.kind === "system" && b.kind === "system") return a.text === b.text;
	if (a.kind === "user" && b.kind === "user") {
		return a.text === b.text && a.markup === b.markup;
	}
	return false;
}

/**
 * Reconcile mirrored Swarm post & live-stream lines into a chat transcript
 * without moving existing messages or creating duplicate bubbles.
 */
export function reconcileSwarmChatLines(
	prevLines: ChatLine[],
	swarm: SwarmSnapshot,
	coordinatorStream: SwarmMemberStreamState | undefined,
): ChatLine[] {
	const postLines: ChatLine[] = [];
	for (const post of swarm.posts) {
		if (!shouldMirrorPostToChat(post)) continue;
		const line = buildMirroredPostLine(swarm.swarmId, post);
		if (line) postLines.push(line);
	}
	const liveLine = buildMirroredLiveLine(swarm, coordinatorStream);

	const postById = new Map<string, ChatLine>(
		postLines.map((line) => [line.id, line]),
	);
	const placedPostIds = new Set<string>();

	const next: ChatLine[] = [];
	for (const existing of prevLines) {
		if (existing.id.startsWith("swarm-live:")) continue;
		const mirrored = postById.get(existing.id);
		if (mirrored) {
			placedPostIds.add(existing.id);
			next.push(chatLinesEqual(existing, mirrored) ? existing : mirrored);
			continue;
		}
		next.push(existing);
	}

	for (const line of postLines) {
		if (!placedPostIds.has(line.id)) {
			next.push(line);
		}
	}

	if (liveLine) {
		const prevLive = prevLines.find((line) => line.id === liveLine.id);
		next.push(
			prevLive && chatLinesEqual(prevLive, liveLine) ? prevLive : liveLine,
		);
	}

	if (
		next.length === prevLines.length &&
		next.every((line, index) => chatLinesEqual(line, prevLines[index]))
	) {
		return prevLines;
	}
	return next;
}

function findLatestSwarmForVault(
	swarmOrder: string[],
	swarms: Record<string, SwarmSnapshot>,
	vaultPath: string | null,
): string | null {
	const targetVault = normalizeVaultKey(vaultPath);
	const matchesVault = (swarm: SwarmSnapshot) => {
		if (!targetVault) return true;
		return normalizeVaultKey(swarm.vaultPath) === targetVault;
	};
	let fallback: string | null = null;
	for (const id of swarmOrder) {
		const swarm = swarms[id];
		if (!swarm || !matchesVault(swarm)) continue;
		if (isActiveSwarmStatus(swarm.status)) return id;
		if (fallback === null) fallback = id;
	}
	return fallback;
}

export type UseSwarmChatBridgeOptions = {
	vaultPath: string | null;
	activeTabId: string;
	providerSessionId: string | null;
	selectedAgentId: string | null;
	selectedAgentName: string;
	modelId: string | null;
};

export type SwarmChatBridge = {
	boundSwarm: SwarmSnapshot | null;
	isSwarmPaneOpen: boolean;
	/** True when normal composer messages should route to the bound Swarm's Orchestrator. */
	canHandleFollowUp: boolean;
	/** Fallback permission request captured while the bound Swarm is active. */
	permissionRequest: PermissionRequest | null;
	dismissPermissionRequest: () => void;
	toggleSwarmPane: () => void;
	handleSwarmSlashCommand: (
		rawGoal: string,
		opts?: { rawMarkup?: string },
	) => Promise<boolean>;
	handleSwarmFollowUp: (
		text: string,
		opts?: { rawMarkup?: string },
	) => Promise<boolean>;
};

export function useSwarmChatBridge({
	vaultPath,
	activeTabId,
	providerSessionId,
	selectedAgentId,
	selectedAgentName,
	modelId,
}: UseSwarmChatBridgeOptions): SwarmChatBridge {
	const { t } = useTranslation("agent");
	const { store: sessionStore } = useAgentSessionScope();
	const startingRef = useRef(false);
	const sendingRef = useRef(false);

	const swarms = useSwarmStore((s) => s.swarms);
	const swarmIdBySession = useSwarmStore((s) => s.swarmIdBySession);
	const hydrated = useSwarmStore((s) => s.hydrated);
	const rightSidebarOpen = useUiStore((s) => s.rightSidebarOpen);
	const activeSidebarSwarmId = useStore(sidebarSwarmState, (s) => s.swarmId);

	// Subscribe to Swarm events & hydrate once in Tauri.
	useEffect(() => {
		const unsub = subscribeSwarmEvents();
		if (isTauri() && !hydrated) {
			void swarmStore
				.getState()
				.hydrate()
				.catch(() => undefined);
		}
		return unsub;
	}, [hydrated]);

	const boundSwarmId = useMemo(() => {
		if (activeTabId && activeTabId !== "draft") {
			const byTab = swarmIdBySession[activeTabId];
			if (byTab && swarms[byTab]) return byTab;
		}
		if (providerSessionId) {
			const byProvider = swarmIdBySession[providerSessionId];
			if (byProvider && swarms[byProvider]) return byProvider;
		}
		return null;
	}, [activeTabId, providerSessionId, swarmIdBySession, swarms]);

	const boundSwarm = boundSwarmId ? (swarms[boundSwarmId] ?? null) : null;

	const coordinatorName = useMemo(
		() =>
			boundSwarm?.members.find((member) => member.isCoordinator)?.name ?? null,
		[boundSwarm],
	);
	const coordinatorStreamKey =
		boundSwarmId && coordinatorName
			? swarmMemberStreamKey(boundSwarmId, coordinatorName)
			: null;
	const coordinatorStream = useSwarmStore((s) =>
		coordinatorStreamKey ? s.streams[coordinatorStreamKey] : undefined,
	);

	const isSwarmPaneOpen = Boolean(
		boundSwarm &&
			rightSidebarOpen &&
			activeSidebarSwarmId === boundSwarm.swarmId,
	);

	const canHandleFollowUp = Boolean(
		boundSwarm &&
			(boundSwarm.status === "running" || boundSwarm.status === "waiting"),
	);

	// Window-targeted Swarm permission listener owned continuously while this
	// session has a bound Swarm so toggling SwarmSidePane never drops approvals.
	const [permissionQueue, setPermissionQueue] = useState<PermissionRequest[]>(
		[],
	);
	useEffect(() => {
		if (!isTauri() || !boundSwarmId) return;
		return listenEventSafe(
			events.agentPermissionRequest(getCurrentWebviewWindow()),
			(payload) => {
				const parsed = parseSwarmSessionId(payload.sessionId);
				if (!parsed || parsed.swarmId !== boundSwarmId) return;
				if (!claimInteractiveRequest(payload.requestId)) return;
				const tagged: PermissionRequest = {
					...payload,
					title: `[${parsed.memberName}] ${payload.title}`,
				};
				setPermissionQueue((prev) => [...prev, tagged]);
			},
		);
	}, [boundSwarmId]);

	const dismissPermissionRequest = useCallback(() => {
		setPermissionQueue((prev) => prev.slice(1));
	}, []);

	// Mirror Orchestrator posts + live stream into the bound chat session's transcript.
	useEffect(() => {
		if (!boundSwarm || !activeTabId || activeTabId === "draft") return;
		sessionStore
			.getState()
			.updateSessionLines(activeTabId, (prevLines) =>
				reconcileSwarmChatLines(prevLines, boundSwarm, coordinatorStream),
			);
	}, [activeTabId, boundSwarm, coordinatorStream, sessionStore]);

	const ensureConversationSession = useCallback(
		(opts: {
			title: string;
			agentId: string;
			agentName: string;
			userLine?: ChatLine;
		}): { sessionId: string; providerSessionId: string | null } => {
			const state = sessionStore.getState();
			const existing =
				state.activeTabId !== "draft"
					? state.sessions.find((item) => item.id === state.activeTabId)
					: undefined;
			if (existing) {
				if (opts.userLine) {
					const userLine = opts.userLine;
					state.updateSessionLines(existing.id, (prev) => [...prev, userLine]);
				}
				return {
					sessionId: existing.id,
					providerSessionId: existing.providerSessionId ?? null,
				};
			}

			const newSessionId = `swarm-chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
			const priorLines = state.draftLines;
			const initialLines = opts.userLine
				? [...priorLines, opts.userLine]
				: [...priorLines];
			const now = new Date().toISOString();
			const record: AgentSessionRecord = {
				id: newSessionId,
				agentId: opts.agentId,
				agentName: opts.agentName,
				source: "local",
				title: opts.title.slice(0, 80) || t("swarm.title"),
				startedAt: now,
				updatedAt: now,
				lines: initialLines,
				status: "completed",
				providerSessionId: null,
				resumeable: false,
			};
			state.hydrateAndActivateSession(record, initialLines, record.title);
			if (vaultPath) {
				sessionMetaStore
					.getState()
					.setSessionVault(
						sessionMetaKey(opts.agentId, newSessionId),
						vaultPath,
					);
			}
			return { sessionId: newSessionId, providerSessionId: null };
		},
		[sessionStore, t, vaultPath],
	);

	const openSwarmInRightSidebar = useCallback(
		(swarmId: string, tab?: "overview" | "board" | "members" | "graph") => {
			swarmStore.getState().openSidePane(swarmId, tab);
			void openOrActivateSidebarTarget({ kind: "swarm", swarmId });
		},
		[],
	);

	const toggleSwarmPane = useCallback(() => {
		if (!boundSwarm) return;
		const openInRightSidebar =
			uiStore.getState().rightSidebarOpen &&
			sidebarSwarmState.getState().swarmId === boundSwarm.swarmId;
		if (openInRightSidebar) {
			swarmStore.getState().closeSidePane();
			toggleSidebarTabs();
			return;
		}
		openSwarmInRightSidebar(boundSwarm.swarmId);
	}, [boundSwarm, openSwarmInRightSidebar]);

	const handleSwarmSlashCommand = useCallback(
		async (
			rawGoal: string,
			opts?: { rawMarkup?: string },
		): Promise<boolean> => {
			const goal = rawGoal.trim();
			const state = swarmStore.getState();

			if (!goal) {
				if (boundSwarm) {
					toggleSwarmPane();
					return true;
				}
				const latestSwarmId = findLatestSwarmForVault(
					state.swarmOrder,
					state.swarms,
					vaultPath,
				);
				if (latestSwarmId) {
					const latestSwarm = state.swarms[latestSwarmId];
					const coordinator = latestSwarm?.members.find(
						(member) => member.isCoordinator,
					);
					const sessionState = sessionStore.getState();
					const shouldSeedGoal =
						sessionState.activeTabId === "draft" &&
						sessionState.draftLines.length === 0 &&
						Boolean(latestSwarm?.goal?.trim());
					const { sessionId, providerSessionId: resolvedProviderId } =
						ensureConversationSession({
							title:
								latestSwarm?.title || latestSwarm?.goal || t("swarm.title"),
							agentId: coordinator?.agentId || selectedAgentId || "",
							agentName:
								coordinator?.agentName || selectedAgentName || t("defaultName"),
							userLine:
								shouldSeedGoal && latestSwarm
									? {
											id: `swarm-goal:${latestSwarmId}`,
											kind: "user",
											text: `/swarm ${latestSwarm.goal.trim()}`,
										}
									: undefined,
						});
					state.bindSessionSwarm(sessionId, latestSwarmId);
					if (resolvedProviderId) {
						state.bindSessionSwarm(resolvedProviderId, latestSwarmId);
					}
					openSwarmInRightSidebar(latestSwarmId, "overview");
					return true;
				}
				return false;
			}

			if (!isTauri()) {
				notifyError(t("swarm.errors.startFailed"));
				return false;
			}
			if (startingRef.current) return false;
			startingRef.current = true;
			try {
				const res = await listAgents();
				const usable = res.agents.filter(
					(agent) =>
						agent.available && !isChatOnlyAgentTemplate(agent.template),
				);
				if (usable.length === 0) {
					notifyError(t("swarm.errors.noAgent"));
					return false;
				}

				const healthy = usable.filter((agent) => agent.lastProbeOk !== false);
				const selectedUsable = selectedAgentId
					? usable.find((agent) => agent.id === selectedAgentId)
					: undefined;
				const defaultUsable = res.defaultId
					? usable.find((agent) => agent.id === res.defaultId)
					: undefined;
				const coordinator =
					selectedUsable ??
					(defaultUsable && defaultUsable.lastProbeOk !== false
						? defaultUsable
						: undefined) ??
					healthy[0] ??
					defaultUsable ??
					usable[0];

				const defaultModels: Record<string, string> = {};
				for (const agent of usable) {
					const pref = loadModelPref(agent.id)?.trim();
					if (pref) defaultModels[agent.id] = pref;
				}
				const coordinatorModelId =
					(coordinator.id === selectedAgentId ? modelId?.trim() : null) ||
					loadModelPref(coordinator.id)?.trim() ||
					null;
				if (coordinatorModelId) {
					defaultModels[coordinator.id] = coordinatorModelId;
				}

				const allowedAgentIds = (healthy.length > 0 ? healthy : usable).map(
					(agent) => agent.id,
				);
				if (!allowedAgentIds.includes(coordinator.id)) {
					allowedAgentIds.unshift(coordinator.id);
				}

				const rolePresets = agentRolesStore
					.getState()
					.roles.map((role) => rolePresetToSwarmHint(role));
				const permissionMode = normalizePermissionMode(
					loadSettings().agentPermissionMode,
				);

				const snapshot = await swarmStore.getState().startSwarm({
					goal,
					coordinatorAgentId: coordinator.id,
					coordinatorModelId,
					vaultPath,
					allowedAgentIds,
					defaultModels,
					rolePresets,
					permissionMode,
				});

				const userLine: ChatLine = {
					id: nextLineId("user"),
					kind: "user",
					text: `/swarm ${goal}`,
					...(opts?.rawMarkup && hasTranscriptChips(opts.rawMarkup)
						? { markup: opts.rawMarkup }
						: {}),
				};
				const { sessionId, providerSessionId: resolvedProviderId } =
					ensureConversationSession({
						title: snapshot.title || goal,
						agentId: coordinator.id,
						agentName:
							coordinator.name || selectedAgentName || t("defaultName"),
						userLine,
					});

				const nextStore = swarmStore.getState();
				nextStore.bindSessionSwarm(sessionId, snapshot.swarmId);
				if (resolvedProviderId) {
					nextStore.bindSessionSwarm(resolvedProviderId, snapshot.swarmId);
				}
				openSwarmInRightSidebar(snapshot.swarmId, "overview");
				return true;
			} catch (err) {
				notifyError(t("swarm.errors.startFailed"), {
					description: errorMessage(err),
				});
				return false;
			} finally {
				startingRef.current = false;
			}
		},
		[
			boundSwarm,
			ensureConversationSession,
			modelId,
			openSwarmInRightSidebar,
			selectedAgentId,
			selectedAgentName,
			sessionStore,
			t,
			toggleSwarmPane,
			vaultPath,
		],
	);

	const handleSwarmFollowUp = useCallback(
		async (text: string, opts?: { rawMarkup?: string }): Promise<boolean> => {
			const trimmed = text.trim();
			if (!boundSwarm || !trimmed) return false;
			if (sendingRef.current) return false;
			sendingRef.current = true;

			const userLine: ChatLine = {
				id: nextLineId("user"),
				kind: "user",
				text: trimmed,
				...(opts?.rawMarkup && hasTranscriptChips(opts.rawMarkup)
					? { markup: opts.rawMarkup }
					: {}),
			};

			const targetSessionId =
				activeTabId && activeTabId !== "draft" ? activeTabId : null;
			if (targetSessionId) {
				sessionStore
					.getState()
					.updateSessionLines(targetSessionId, (prev) => [...prev, userLine]);
			}

			try {
				await swarmStore
					.getState()
					.sendMessage(boundSwarm.swarmId, trimmed, "coordinator");
				return true;
			} catch (err) {
				if (targetSessionId) {
					sessionStore
						.getState()
						.updateSessionLines(targetSessionId, (prev) =>
							prev.filter((line) => line.id !== userLine.id),
						);
				}
				notifyError(t("swarm.errors.sendFailed"), {
					description: errorMessage(err),
				});
				return false;
			} finally {
				sendingRef.current = false;
			}
		},
		[activeTabId, boundSwarm, sessionStore, t],
	);

	return {
		boundSwarm,
		isSwarmPaneOpen,
		canHandleFollowUp,
		permissionRequest: permissionQueue[0] ?? null,
		dismissPermissionRequest,
		toggleSwarmPane,
		handleSwarmSlashCommand,
		handleSwarmFollowUp,
	};
}
