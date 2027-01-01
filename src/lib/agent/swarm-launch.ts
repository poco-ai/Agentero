import { agentRolesStore } from "@/lib/agent/agent-roles";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import { type AgentListResponse, loadModelPref } from "@/lib/agent/api";
import type { ChatLine } from "@/lib/agent/chat-state";
import {
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { rolePresetToSwarmHint } from "@/lib/agent/swarm-types";

/** Keep launch preferences consistent between chat and document actions. */
export function swarmLaunchOptions(
	res: AgentListResponse,
	selectedAgentId?: string | null,
	modelId?: string | null,
) {
	const usable = res.agents.filter((agent) => agent.available);
	if (!usable.length) return null;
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
	return {
		coordinator,
		options: {
			coordinatorAgentId: coordinator.id,
			coordinatorModelId,
			allowedAgentIds,
			defaultModels,
			rolePresets,
		},
	};
}

export function createSwarmConversation(
	vaultPath: string | null,
	title: string,
	agentId: string,
	agentName: string,
	initialLines: ChatLine[],
) {
	const newSessionId = `swarm-chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	const now = new Date().toISOString();
	const record: AgentSessionRecord = {
		id: newSessionId,
		agentId: agentId,
		agentName: agentName,
		source: "local",
		title: title.slice(0, 80),
		startedAt: now,
		updatedAt: now,
		lines: initialLines,
		status: "completed",
		providerSessionId: null,
		resumeable: false,
	};

	if (vaultPath) {
		sessionMetaStore
			.getState()
			.setSessionVault(sessionMetaKey(agentId, newSessionId), vaultPath);
	}

	return record;
}
