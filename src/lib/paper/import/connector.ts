/**
 * Zotero Connector–compatible local server control (Host :23119).
 */

import {
	type ConnectorProgress,
	type ConnectorStatus,
	commands,
} from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

/** Wire shapes from the generated bindings (also the event payloads). */
export type { ConnectorProgress, ConnectorStatus };

export async function connectorGetStatus(): Promise<ConnectorStatus> {
	if (!isTauri()) {
		return {
			enabled: false,
			listening: false,
			port: 23119,
			boundAddress: null,
			lastError: null,
			lastErrorCode: null,
			vaultPath: null,
			parentDir: "papers",
			activeAttachments: [],
		};
	}
	return callCommand(() => commands.connectorGetStatus());
}

export async function connectorSetEnabled(
	enabled: boolean,
): Promise<ConnectorStatus> {
	if (!isTauri()) {
		return connectorGetStatus();
	}
	return callCommand(() => commands.connectorSetEnabled({ enabled }));
}

export async function connectorSetPort(port: number): Promise<ConnectorStatus> {
	if (!isTauri()) return connectorGetStatus();
	return callCommand(() => commands.connectorSetPort({ port }));
}

export async function connectorSetVault(
	vaultPath: string | null,
	parentDir: string,
): Promise<void> {
	if (!isTauri()) return;
	await callCommand(() => commands.connectorSetVault({ vaultPath, parentDir }));
}
