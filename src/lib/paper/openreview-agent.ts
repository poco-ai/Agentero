import i18n from "@/i18n";
import {
	cancelAgentRun,
	listAgents,
	runOnce,
	waitForAgentTerminal,
} from "@/lib/agent";
import { loadSettings } from "@/lib/settings";
import { resolveTranslateAgent } from "@/lib/translate";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getVaultPath } from "@/lib/vault/store";

/** Resolve the provider once per action. Each passage still gets a fresh turn. */
export async function prepareOpenReviewAgent(
	seat: "translate" | "qa",
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const settings = loadSettings();
	// Keep remote routing, but use the agent scratch directory locally.
	// Neither path needs a hosted vault CLI or personal chat instructions.
	const vault = getVaultPath();
	const vaultPath = vault && isRemoteVaultHandle(vault) ? vault : undefined;
	const { agentId, modelId } = resolveTranslateAgent(
		seat === "translate" ? settings.translate : settings.pdfAsk,
		await listAgents().catch(() => null),
	);
	signal.throwIfAborted();
	if (!agentId) {
		throw new Error(
			i18n.t(
				seat === "translate"
					? "viewer:selection.translateNoAgent"
					: "viewer:pdfAsk.noAgent",
			),
		);
	}
	return async (prompt: string) => {
		signal.throwIfAborted();
		const failed = i18n.t("viewer:pdfAsk.agentFailed");
		// Unsubscribe immediately on stop. A late acceptance still supplies the
		// id needed to cancel the host run after the user has switched papers.
		let sessionId: string | undefined;
		const cancel = () => {
			if (!sessionId) return;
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
						workflow: seat === "translate" ? "translate" : "openreview",
						personalPrompt: "",
						responseLanguage: "auto",
						prompt,
						permissionMode: "restricted",
						hideFromChatHistory: true,
					});
				},
				{
					signal,
					fallbackError: failed,
					onAccepted: (accepted) => {
						sessionId = accepted.sessionId;
						if (signal.aborted) cancel();
					},
				},
			);
			signal.throwIfAborted();
			// ACP reports refusal and token limits as completed events too.
			// Older providers may omit the stop reason entirely.
			if (
				(result.stopReason && !/^end_?turn$/i.test(result.stopReason)) ||
				!result.content.trim()
			)
				throw new Error(failed);
			return result.content.trim();
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	};
}
