/**
 * Loopback MCP server control (Host :8765 by default).
 */

import { commands } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

export const DEFAULT_MCP_PORT = 8765;

export type McpStatus = {
	enabled: boolean;
	listening: boolean;
	port: number;
	url: string | null;
	lastError: string | null;
	vaultPath: string | null;
};

const idle = (port = DEFAULT_MCP_PORT): McpStatus => ({
	enabled: false,
	listening: false,
	port,
	url: null,
	lastError: null,
	vaultPath: null,
});

export async function mcpGetStatus(): Promise<McpStatus> {
	if (!isTauri()) return idle();
	return callCommand(() => commands.mcpGetStatus());
}

export async function mcpSetEnabled(enabled: boolean): Promise<McpStatus> {
	if (!isTauri()) return idle();
	return callCommand(() => commands.mcpSetEnabled({ enabled }));
}

export async function mcpSetPort(port: number): Promise<McpStatus> {
	if (!isTauri()) return idle(port);
	return callCommand(() => commands.mcpSetPort({ port }));
}

export async function mcpSetVault(vaultPath: string | null): Promise<void> {
	if (!isTauri()) return;
	await callCommand(() => commands.mcpSetVault({ vaultPath }));
}

/** Sync recent local vaults so MCP `vault_list` can target any of them. */
export async function mcpSetKnownVaults(vaults: string[]): Promise<void> {
	if (!isTauri()) return;
	await callCommand(() => commands.mcpSetKnownVaults({ vaults }));
}

export async function mcpSetParentDir(parentDir: string): Promise<void> {
	if (!isTauri()) return;
	const dir = parentDir
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	if (!dir) return;
	await callCommand(() => commands.mcpSetParentDir({ parentDir: dir }));
}
