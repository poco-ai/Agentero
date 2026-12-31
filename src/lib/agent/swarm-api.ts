/**
 * Tauri IPC wrapper and event subscriptions for Agentero Swarm Mode.
 *
 * Uses the generated `tauri-specta` command & event bindings from
 * `@/generated/bindings` wrapped in {@link callCommand} so Rust and
 * TypeScript stay compile-time verified, and subscribes window-targeted
 * `agent:stream` / `agent:tool` listeners on the current WebviewWindow.
 */

import type { UnlistenFn } from "@tauri-apps/api/event";
import { commands, events } from "@/generated/bindings";
import type {
	SwarmAddMemberRequest,
	SwarmPostEvent,
	SwarmSendRequest,
	SwarmSnapshot,
	SwarmStartRequest,
	SwarmStreamEvent,
	SwarmUpdatedEvent,
} from "@/lib/agent/swarm-types";
import { callCommand } from "@/lib/platform/ipc";
import {
	listenEventSafe,
	listenWindowEventSafe,
} from "@/lib/platform/tauri-events";

const SWARM_CALL_OPTS = {
	desktopOnly: "Swarm mode requires the Tauri desktop app.",
};

export function startSwarm(request: SwarmStartRequest): Promise<SwarmSnapshot> {
	return callCommand<SwarmSnapshot>(
		() => commands.agentSwarmStart(request),
		SWARM_CALL_OPTS,
	);
}

export function addSwarmMember(
	request: SwarmAddMemberRequest,
): Promise<SwarmSnapshot> {
	return callCommand<SwarmSnapshot>(
		() => commands.agentSwarmAddMember(request),
		SWARM_CALL_OPTS,
	);
}

export function sendSwarmMessage(
	request: SwarmSendRequest,
): Promise<SwarmSnapshot> {
	return callCommand<SwarmSnapshot>(
		() => commands.agentSwarmSend(request),
		SWARM_CALL_OPTS,
	);
}

export function listSwarms(): Promise<SwarmSnapshot[]> {
	return callCommand<SwarmSnapshot[]>(
		() => commands.agentSwarmList(),
		SWARM_CALL_OPTS,
	);
}

export function getSwarm(swarmId: string): Promise<SwarmSnapshot> {
	return callCommand<SwarmSnapshot>(
		() => commands.agentSwarmGet(swarmId),
		SWARM_CALL_OPTS,
	);
}

export function killSwarmMember(
	swarmId: string,
	memberName: string,
): Promise<SwarmSnapshot> {
	return callCommand<SwarmSnapshot>(
		() => commands.agentSwarmKillMember(swarmId, memberName),
		SWARM_CALL_OPTS,
	);
}

export function interruptSwarm(swarmId: string): Promise<SwarmSnapshot> {
	return callCommand<SwarmSnapshot>(
		() => commands.agentSwarmInterrupt(swarmId),
		SWARM_CALL_OPTS,
	);
}

export function stopSwarm(swarmId: string): Promise<SwarmSnapshot> {
	return callCommand<SwarmSnapshot>(
		() => commands.agentSwarmStop(swarmId),
		SWARM_CALL_OPTS,
	);
}

export function deleteSwarm(swarmId: string): Promise<boolean> {
	return callCommand<boolean>(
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
	const off = listenEventSafe(events.agentSwarmUpdated, handler);
	return off.ready.then(() => off);
}

export function listenSwarmPost(
	handler: (event: SwarmPostEvent) => void,
): Promise<UnlistenFn> {
	const off = listenEventSafe(events.agentSwarmPost, handler);
	return off.ready.then(() => off);
}

export function listenSwarmStream(
	handler: (event: SwarmStreamEvent) => void,
): Promise<UnlistenFn> {
	const off = listenEventSafe(events.agentSwarmStream, handler);
	return off.ready.then(() => off);
}

export function listenAgentStreamForSwarm(
	handler: (event: RawSwarmAgentStreamPayload) => void,
): Promise<UnlistenFn> {
	const off = listenWindowEventSafe(events.agentStream, (payload) =>
		handler(payload as RawSwarmAgentStreamPayload),
	);
	return off.ready.then(() => off);
}

export function listenAgentToolForSwarm(
	handler: (event: RawSwarmAgentToolPayload) => void,
): Promise<UnlistenFn> {
	const off = listenWindowEventSafe(events.agentTool, (payload) =>
		handler(payload as RawSwarmAgentToolPayload),
	);
	return off.ready.then(() => off);
}
