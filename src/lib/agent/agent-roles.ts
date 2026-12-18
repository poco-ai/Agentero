/**
 * Dynamic Agent Role Presets & Favorite Harnesses.
 *
 * Lets users assign specialized roles (e.g., "Writing -> Antigravity / Claude",
 * "Coding -> Codex", "Literature -> Claude / OpenCode") with bound harness,
 * optional model/effort, and role instructions, plus star favorite harnesses
 * for fast Tab cycling in the composer.
 */

import { createStore, useStore } from "zustand";
import type { AgentTemplate } from "@/lib/agent/api";
import type { AgentOption } from "@/lib/agent/chat-state";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";

const STORAGE_KEY = "agentero.agent-roles.v1";

export type AgentRoleIcon =
	| "pen-line"
	| "book-open"
	| "code"
	| "search"
	| "sparkles"
	| "bot";

export type AgentRolePreset = {
	id: string;
	name: string;
	description?: string;
	icon: AgentRoleIcon;
	/** Explicit registered harness ID, if bound by the user. */
	agentId?: string | null;
	/** Fallback template preference when `agentId` is not explicitly set. */
	preferredTemplates?: AgentTemplate[];
	modelId?: string | null;
	effortId?: string | null;
	/** Concise role directive prepended to prompts while this role is active. */
	instructions?: string;
	builtin?: boolean;
};

export const BUILTIN_AGENT_ROLES: AgentRolePreset[] = [
	{
		id: "role-writing",
		name: "Writing",
		description: "Academic drafting, polishing, LaTeX & prose",
		icon: "pen-line",
		preferredTemplates: ["antigravity-acp", "claude-acp", "opencode"],
		instructions:
			"Role: Academic Writing Assistant. Prioritize clear argument structure, scholarly tone, faithful citations, and crisp prose.",
		builtin: true,
	},
	{
		id: "role-literature",
		name: "Literature",
		description: "Deep paper reading, claims, methodology & comparison",
		icon: "book-open",
		preferredTemplates: ["claude-acp", "opencode", "antigravity-acp"],
		instructions:
			"Role: Literature Review Analyst. Ground every claim in exact paper sections, equations, or experiments; highlight limitations and open questions.",
		builtin: true,
	},
	{
		id: "role-coding",
		name: "Coding",
		description: "Implementation, debugging, experiments & scripts",
		icon: "code",
		preferredTemplates: ["codex-acp", "claude-acp", "opencode"],
		instructions:
			"Role: Research Engineer. Write clean, reproducible code, verify edge cases, and explain concrete file edits.",
		builtin: true,
	},
	{
		id: "role-research",
		name: "Research",
		description: "Broad exploration, brainstorming & synthesis",
		icon: "search",
		preferredTemplates: ["opencode", "antigravity-acp", "claude-acp"],
		instructions:
			"Role: Research Strategist. Synthesize ideas across sources, surface trade-offs, and propose testable hypotheses.",
		builtin: true,
	},
];

type PersistedRoles = {
	roles: AgentRolePreset[];
	favoriteAgentIds: string[];
	activeRoleBySession: Record<string, string | null>;
};

export type AgentRolesState = PersistedRoles & {
	upsertRole: (
		role: Omit<AgentRolePreset, "id"> & { id?: string },
	) => AgentRolePreset;
	deleteRole: (roleId: string) => void;
	resetBuiltinRoles: () => void;
	toggleFavoriteAgent: (agentId: string) => void;
	setSessionRole: (sessionKey: string, roleId: string | null) => void;
};

function loadInitial(): PersistedRoles {
	const raw = readJsonStorage<Partial<PersistedRoles>>(STORAGE_KEY, {});
	const savedRoles = Array.isArray(raw.roles) ? raw.roles : null;
	return {
		roles:
			savedRoles && savedRoles.length > 0 ? savedRoles : BUILTIN_AGENT_ROLES,
		favoriteAgentIds: Array.isArray(raw.favoriteAgentIds)
			? raw.favoriteAgentIds
			: [],
		activeRoleBySession:
			raw.activeRoleBySession && typeof raw.activeRoleBySession === "object"
				? raw.activeRoleBySession
				: {},
	};
}

function persist(state: PersistedRoles): void {
	writeJsonStorage(STORAGE_KEY, {
		roles: state.roles,
		favoriteAgentIds: state.favoriteAgentIds,
		activeRoleBySession: state.activeRoleBySession,
	});
}

/** Resolve the best available AgentOption for a role preset. */
export function resolveAgentForRole(
	role: AgentRolePreset,
	options: AgentOption[],
): AgentOption | null {
	if (!options.length) return null;

	if (role.agentId) {
		const exact = options.find((opt) => opt.id === role.agentId);
		if (exact) return exact;
	}
	if (role.preferredTemplates?.length) {
		for (const tpl of role.preferredTemplates) {
			const match = options.find((opt) => opt.template === tpl);
			if (match) return match;
		}
	}
	return null;
}

export const agentRolesStore = createStore<AgentRolesState>((set) => {
	const updateAndPersist = (
		updater: (state: AgentRolesState) => Partial<PersistedRoles>,
	) => {
		set((prev) => {
			const patch = updater(prev);
			const next = { ...prev, ...patch };
			persist(next);
			return patch;
		});
	};

	return {
		...loadInitial(),

		upsertRole: (input) => {
			const id =
				input.id?.trim() ||
				`role-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
			const role: AgentRolePreset = {
				...input,
				id,
				name: input.name.trim() || "Custom Role",
				icon: input.icon ?? "sparkles",
			};
			updateAndPersist((s) => {
				const exists = s.roles.some((item) => item.id === id);
				return {
					roles: exists
						? s.roles.map((item) => (item.id === id ? role : item))
						: [...s.roles, role],
				};
			});
			return role;
		},

		deleteRole: (roleId) => {
			updateAndPersist((s) => {
				const activeRoleBySession: Record<string, string | null> = {};
				for (const [k, v] of Object.entries(s.activeRoleBySession)) {
					activeRoleBySession[k] = v === roleId ? null : v;
				}
				return {
					roles: s.roles.filter((r) => r.id !== roleId),
					activeRoleBySession,
				};
			});
		},

		resetBuiltinRoles: () => {
			updateAndPersist((s) => {
				const custom = s.roles.filter((r) => !r.builtin);
				return { roles: [...BUILTIN_AGENT_ROLES, ...custom] };
			});
		},

		toggleFavoriteAgent: (agentId) => {
			if (!agentId) return;
			updateAndPersist((s) => {
				const exists = s.favoriteAgentIds.includes(agentId);
				return {
					favoriteAgentIds: exists
						? s.favoriteAgentIds.filter((id) => id !== agentId)
						: [...s.favoriteAgentIds, agentId],
				};
			});
		},

		setSessionRole: (sessionKey, roleId) => {
			if (!sessionKey) return;
			updateAndPersist((s) => ({
				activeRoleBySession: {
					...s.activeRoleBySession,
					[sessionKey]: roleId,
				},
			}));
		},
	};
});

export function useAgentRolesStore<T>(
	selector: (state: AgentRolesState) => T,
): T {
	return useStore(agentRolesStore, selector);
}
