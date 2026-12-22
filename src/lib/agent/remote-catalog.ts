import { commands } from "@/generated/bindings";
import type { CatalogEntry, ProbeResult } from "@/lib/agent/api-types";
import { callCommand } from "@/lib/platform/ipc";
/** Catalog-style scan of common agents on the remote host. */
export type RemoteAgentScanResponse = {
	sessionId: string;
	destination: string;
	entries: CatalogEntry[];
};

export async function remoteAgentScan(
	sessionId: string,
): Promise<RemoteAgentScanResponse> {
	return callCommand(() => commands.remoteAgentScan({ sessionId }), {
		fallback: "Failed to scan remote agents",
	});
}

/** ACP initialize probe for one catalog template on the remote host. */
export async function remoteAgentProbe(
	sessionId: string,
	templateId: string,
): Promise<ProbeResult> {
	return callCommand(
		() => commands.remoteAgentProbe({ sessionId, templateId }),
		{
			fallback: "Failed to probe remote agent",
		},
	);
}

/**
 * Open Terminal: after Enter, `ssh -t` into the remote host and run the
 * template install command (e.g. Claude ACP adapter via npm). Same confirm UX as local.
 */
export async function remoteAgentOpenInstallTerminal(
	sessionId: string,
	templateId: string,
): Promise<void> {
	await callCommand(
		() => commands.remoteAgentOpenInstallTerminal({ sessionId, templateId }),
		{
			fallback: "Failed to open remote install terminal",
		},
	);
}
