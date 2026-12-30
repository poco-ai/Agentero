import i18n from "@/i18n";
import {
	cancelAgentRun,
	listAgents,
	runOnce,
	waitForAgentTerminal,
} from "@/lib/agent";
import { loadSettings } from "@/lib/settings";
import { resolveTranslateAgent } from "@/lib/translate";
import { getVaultPath } from "@/lib/vault/store";

/** A fresh turn, never the live composer or a paper's translation session. */
export async function runOpenReviewAgent(
	workflow: "translate" | "qa",
	prompt: string,
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	const settings = loadSettings();
	const vaultPath = getVaultPath() ?? undefined;
	const { agentId, modelId } = resolveTranslateAgent(
		workflow === "translate" ? settings.translate : settings.pdfAsk,
		await listAgents().catch(() => null),
	);
	signal.throwIfAborted();
	if (!agentId) {
		throw new Error(
			i18n.t(
				workflow === "translate"
					? "viewer:selection.translateNoAgent"
					: "viewer:pdfAsk.noAgent",
			),
		);
	}
	const failed = i18n.t("viewer:pdfAsk.agentFailed");
	// A stop can race with IPC acceptance. Keep the listeners until we know
	// which session to cancel, including when the user has already switched papers.
	const pending = new AbortController();
	let sessionId: string | undefined;
	const cancel = () => {
		if (!sessionId) return;
		pending.abort();
		void cancelAgentRun(sessionId).catch(() => undefined);
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const { result } = await waitForAgentTerminal(
			() => {
				signal.throwIfAborted();
				return runOnce({
					agentId,
					modelId,
					vaultPath,
					workflow,
					prompt,
					permissionMode: "restricted",
					hideFromChatHistory: true,
				});
			},
			{
				signal: pending.signal,
				fallbackError: failed,
				onAccepted: (accepted) => {
					sessionId = accepted.sessionId;
					if (signal.aborted) cancel();
				},
			},
		);
		signal.throwIfAborted();
		if (result.stopReason === "cancelled" || !result.content.trim())
			throw new Error(failed);
		return result.content.trim();
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}
