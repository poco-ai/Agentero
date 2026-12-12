/**
 * Tauri IPC wrapper and event subscriptions for Agentero Swarm Mode.
 *
 * Uses the generated `tauri-specta` command & event bindings from
 * `@/lib/core/bindings` wrapped in {@link callApiResult} so Rust and
 * TypeScript stay compile-time verified, and subscribes window-targeted
 * `agent:stream` / `agent:tool` listeners on the current WebviewWindow.
 */

import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type {
	SwarmAddMemberRequest,
	SwarmPostEvent,
	SwarmSendRequest,
	SwarmSnapshot,
	SwarmStartRequest,
	SwarmStreamEvent,
	SwarmUpdatedEvent,
} from "@/lib/agent/swarm-types";
import { commands, events } from "@/lib/core/bindings";
import { callApiResult } from "@/lib/core/ipc";

const SWARM_CALL_OPTS = {
	desktopOnly: "Swarm mode requires the Tauri desktop app.",
};

export function startSwarm(request: SwarmStartRequest): Promise<SwarmSnapshot> {
	return callApiResult<SwarmSnapshot>(
		() => commands.agentSwarmStart(request),
		SWARM_CALL_OPTS,
	);
}

export function sendSwarmMessage(
	request: SwarmSendRequest,
): Promise<SwarmSnapshot> {
	return callApiResult<SwarmSnapshot>(
		() => commands.agentSwarmSend(request),
		SWARM_CALL_OPTS,
	);
}

export function listSwarms(): Promise<SwarmSnapshot[]> {
	return callApiResult<SwarmSnapshot[]>(
		() => commands.agentSwarmList(),
		SWARM_CALL_OPTS,
	);
}

export function getSwarm(swarmId: string): Promise<SwarmSnapshot> {
	return callApiResult<SwarmSnapshot>(
		() => commands.agentSwarmGet(swarmId),
		SWARM_CALL_OPTS,
	);
}

export function addSwarmMember(
	request: SwarmAddMemberRequest,
): Promise<SwarmSnapshot> {
	return callApiResult<SwarmSnapshot>(
		() => commands.agentSwarmAddMember(request),
		SWARM_CALL_OPTS,
	);
}

export function killSwarmMember(
	swarmId: string,
	memberName: string,
): Promise<SwarmSnapshot> {
	return callApiResult<SwarmSnapshot>(
		() => commands.agentSwarmKillMember(swarmId, memberName),
		SWARM_CALL_OPTS,
	);
}

export function interruptSwarm(swarmId: string): Promise<SwarmSnapshot> {
	return callApiResult<SwarmSnapshot>(
		() => commands.agentSwarmInterrupt(swarmId),
		SWARM_CALL_OPTS,
	);
}

export function stopSwarm(swarmId: string): Promise<SwarmSnapshot> {
	return callApiResult<SwarmSnapshot>(
		() => commands.agentSwarmStop(swarmId),
		SWARM_CALL_OPTS,
	);
}

export function deleteSwarm(swarmId: string): Promise<boolean> {
	return callApiResult<boolean>(
		() => commands.agentSwarmDelete(swarmId),
		SWARM_CALL_OPTS,
	);
}

/** Raw payload accepted from `agent:stream` (supports both `chunk` and `delta`). */
export type RawSwarmAgentStreamPayload = {
	sessionId: string;
	chunk?: string;
	delta?: string;
	kind?: string;
};

/** Raw payload accepted from `agent:tool` (supports both `toolCallId` and `toolId`). */
export type RawSwarmAgentToolPayload = {
	sessionId: string;
	toolCallId?: string;
	toolId?: string;
	title?: string | null;
	kind?: string | null;
	status?: string | null;
};

export function listenSwarmUpdated(
	handler: (event: SwarmUpdatedEvent) => void,
): Promise<UnlistenFn> {
	return events.agentSwarmUpdated.listen((event) => handler(event.payload));
}

export function listenSwarmPost(
	handler: (event: SwarmPostEvent) => void,
): Promise<UnlistenFn> {
	return events.agentSwarmPost.listen((event) => handler(event.payload));
}

export function listenSwarmStream(
	handler: (event: SwarmStreamEvent) => void,
): Promise<UnlistenFn> {
	return events.agentSwarmStream.listen((event) => handler(event.payload));
}

export function listenAgentStreamForSwarm(
	handler: (event: RawSwarmAgentStreamPayload) => void,
): Promise<UnlistenFn> {
	return events
		.agentStream(getCurrentWebviewWindow())
		.listen((event) => handler(event.payload as RawSwarmAgentStreamPayload));
}

export function listenAgentToolForSwarm(
	handler: (event: RawSwarmAgentToolPayload) => void,
): Promise<UnlistenFn> {
	return events
		.agentTool(getCurrentWebviewWindow())
		.listen((event) => handler(event.payload as RawSwarmAgentToolPayload));
}
