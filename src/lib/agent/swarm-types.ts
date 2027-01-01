/**
 * Shared types and helpers for Agentero Swarm Mode.
 *
 * The IPC payload types mirror the Rust Host contract byte-for-byte
 * (`src-tauri/src/features/agent/swarm/types.rs`).
 */

import type {
	SwarmMemberStatus,
	SwarmRoleHint_Deserialize as SwarmRoleHint,
	SwarmStatus,
} from "@/generated/bindings";
import type { AgentRolePreset } from "@/lib/agent/agent-roles";

export type {
	SwarmAccessMode,
	SwarmAddMemberRequest_Deserialize as SwarmAddMemberRequest,
	SwarmMemberSnapshot_Serialize as SwarmMemberSnapshot,
	SwarmPost_Serialize as SwarmPost,
	SwarmPostEvent_Serialize as SwarmPostEvent,
	SwarmPostKind,
	SwarmSendRequest_Deserialize as SwarmSendRequest,
	SwarmSnapshot_Serialize as SwarmSnapshot,
	SwarmStartRequest_Deserialize as SwarmStartRequest,
	SwarmStreamEvent_Serialize as SwarmStreamEvent,
	SwarmUpdatedEvent_Serialize as SwarmUpdatedEvent,
} from "@/generated/bindings";
export type { SwarmMemberStatus, SwarmRoleHint, SwarmStatus };

export type SwarmSemanticTag = "DONE" | "FAIL" | "ASK" | "FIX" | "INFO" | "WIN";

export type ParsedPostSemanticTag = {
	tag: SwarmSemanticTag | null;
	body: string;
};

/** Live tool call tracked per Swarm member from stream/tool events. */
export type SwarmMemberLiveTool = {
	id: string;
	title: string;
	kind?: string | null;
	status: string;
	updatedAt: number;
};

/** Transient per-member live stream buffer rendered in the Member Inspector and Roster. */
export type SwarmMemberStreamState = {
	sessionId: string;
	text: string;
	reasoning: string;
	tools: SwarmMemberLiveTool[];
	activeToolTitle: string | null;
	updatedAt: number;
};

export type ParsedSwarmSessionId = {
	swarmId: string;
	memberName: string;
	turnSeq: string;
};

const SWARM_SESSION_PREFIX = "swarm:";

/**
 * Parse a Swarm ACP turn session id (`swarm:<swarmId>:<memberName>:<turnSeq>`).
 * Returns `null` for ordinary single-agent sessions.
 */
export function parseSwarmSessionId(
	sessionId: string | null | undefined,
): ParsedSwarmSessionId | null {
	if (!sessionId?.startsWith(SWARM_SESSION_PREFIX)) return null;
	const parts = sessionId.split(":");
	if (parts.length < 4) return null;
	const swarmId = parts[1]?.trim();
	const turnSeq = parts[parts.length - 1]?.trim();
	const memberName = parts.slice(2, -1).join(":").trim();
	if (!swarmId || !memberName || !turnSeq) return null;
	return { swarmId, memberName, turnSeq };
}

export function swarmMemberStreamKey(
	swarmId: string,
	memberName: string,
): string {
	return `${swarmId}::${memberName}`;
}

export function isTerminalSwarmStatus(status: SwarmStatus): boolean {
	return (
		status === "done" ||
		status === "budget-exceeded" ||
		status === "failed" ||
		status === "stopped"
	);
}

export function isActiveSwarmStatus(status: SwarmStatus): boolean {
	return status === "running" || status === "waiting" || status === "stalled";
}

export function isSwarmMemberActive(status: SwarmMemberStatus): boolean {
	return (
		status === "starting" ||
		status === "running" ||
		status === "awaiting-permission"
	);
}

/** Valid worker roster name pattern matching backend validation. */
export const SWARM_MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export const RESERVED_SWARM_MEMBER_NAMES = new Set([
	"coordinator",
	"all",
	"user",
]);

export function normalizeSwarmMemberName(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^a-z0-9_-]/g, "");
}

export function isValidSwarmMemberName(raw: string): boolean {
	const name = raw.trim();
	if (!SWARM_MEMBER_NAME_RE.test(name)) return false;
	return !RESERVED_SWARM_MEMBER_NAMES.has(name);
}

const READ_ONLY_ROLE_IDS = new Set(["role-literature", "role-research"]);

const SEMANTIC_TAG_LEADING_RE =
	/^\s*\[(done|fail|ask|fix|info|win)\](?:\s*[:\-–—]\s*|\s+|$)/i;

const SEMANTIC_TAG_AFTER_MENTIONS_RE =
	/^(\s*(?:@[a-z0-9_-]+\s+)+)\[(done|fail|ask|fix|info|win)\](?:\s*[:\-–—]\s*|\s+|$)/i;

/**
 * Parse a leading Claw-Orchestrator-style semantic tag (`[done]`, `[fail]`,
 * `[ask]`, `[fix]`, `[info]`, `[win]`) from a Swarm board post.
 * Also recognizes tags immediately following leading `@mention` prefixes.
 */
export function parsePostSemanticTag(content: string): ParsedPostSemanticTag {
	if (!content) return { tag: null, body: "" };

	const direct = SEMANTIC_TAG_LEADING_RE.exec(content);
	if (direct) {
		const tag = direct[1].toUpperCase() as SwarmSemanticTag;
		const body = content.slice(direct[0].length).trimStart();
		return { tag, body };
	}

	const afterMentions = SEMANTIC_TAG_AFTER_MENTIONS_RE.exec(content);
	if (afterMentions) {
		const prefix = afterMentions[1].trim();
		const tag = afterMentions[2].toUpperCase() as SwarmSemanticTag;
		const rest = content.slice(afterMentions[0].length).trimStart();
		return {
			tag,
			body: rest ? `${prefix} ${rest}` : prefix,
		};
	}

	return { tag: null, body: content };
}

/**
 * Extract a clean single-line headline preview from post markdown body
 * for the Forum pane's collapsed view.
 */
export function extractPostHeadline(body: string): {
	headline: string;
	hasMore: boolean;
} {
	const trimmed = body.trim();
	if (!trimmed) return { headline: "", hasMore: false };
	const lines = trimmed.split(/\r?\n/);
	let firstIdx = 0;
	while (firstIdx < lines.length && lines[firstIdx].trim() === "") {
		firstIdx += 1;
	}
	const rawFirst = (lines[firstIdx] ?? "").trim();
	const cleaned = rawFirst
		.replace(/^#{1,6}\s+/, "")
		.replace(/^[-*+]\s+/, "")
		.trim();
	const restLines = lines.slice(firstIdx + 1).some((l) => l.trim().length > 0);
	const headline = cleaned || rawFirst;
	return {
		headline,
		hasMore: restLines || headline.length > 110,
	};
}

/** Convert an Agent Role Preset into a Swarm role recruitment hint. */
export function rolePresetToSwarmHint(
	role: AgentRolePreset,
	readOnlyOverride?: boolean,
): SwarmRoleHint {
	return {
		id: role.id,
		name: role.name,
		description: role.description ?? null,
		agentId: role.agentId ?? null,
		preferredTemplates: role.preferredTemplates
			? [...role.preferredTemplates]
			: [],
		instructions: role.instructions ?? null,
		readOnly: readOnlyOverride ?? READ_ONLY_ROLE_IDS.has(role.id),
	};
}

const SWARM_CONTROL_BLOCK_RE =
	/<swarm-(title|add|post|kill|done)\b[^>]*>[\s\S]*?<\/swarm-\1>/gi;
const SWARM_SELF_CLOSING_RE = /<swarm-kill\b[^>]*\/>/gi;
const SWARM_OPEN_TAIL_RE =
	/<swarm-(?:title|add|post|kill|done)(?:\b[\s\S]*)?$/i;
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
