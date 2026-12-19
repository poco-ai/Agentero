import {
	type AgentTurnFinalizationOutcome,
	registerAgentTurnFinalizer,
} from "@/lib/agent/runtime/turn-finalizers";
import {
	completeTrace,
	failTrace,
	readPdfVisualTrace,
	takePendingVisualTraces,
	writePdfVisualTrace,
} from "@/lib/pdf/agent-trace";
import {
	appendAskAssistantMessage,
	readPdfAskThread,
	takePendingAskThreads,
	writePdfAskThread,
} from "@/lib/pdf/ask";

async function finalizePdfVisualTraces(
	runtimeSessionId: string,
	outcome: AgentTurnFinalizationOutcome,
): Promise<void> {
	const pending = takePendingVisualTraces(runtimeSessionId);
	if (!pending.length) return;
	await Promise.all(
		pending.map(async ({ paperAbsPath, traceId }) => {
			try {
				const current = await readPdfVisualTrace(paperAbsPath, traceId);
				if (!current) return;
				const next =
					outcome.kind === "completed"
						? completeTrace(current, {
								providerSessionId: outcome.providerSessionId ?? undefined,
								answerSnapshot: outcome.answerSnapshot,
								sources: outcome.sources,
							})
						: failTrace(current, {
								error: outcome.error,
								providerSessionId: outcome.providerSessionId ?? undefined,
								answerSnapshot: outcome.answerSnapshot,
							});
				await writePdfVisualTrace(paperAbsPath, next);
			} catch {
				// Trace persistence is best-effort; chat already settled.
			}
		}),
	);
}

async function finalizePdfAskThreads(
	runtimeSessionId: string,
	outcome: AgentTurnFinalizationOutcome,
): Promise<void> {
	const pending = takePendingAskThreads(runtimeSessionId);
	if (!pending.length) return;
	const content =
		outcome.kind === "completed"
			? (outcome.answerSnapshot ?? "").trim()
			: (outcome.answerSnapshot ?? outcome.error).trim() || outcome.error;
	if (!content) return;
	const sources =
		outcome.kind === "completed" && outcome.sources?.length
			? outcome.sources.map((uri) => ({ uri }))
			: undefined;
	await Promise.all(
		pending.map(async ({ paperAbsPath, threadId }) => {
			try {
				const current = await readPdfAskThread(paperAbsPath, threadId);
				if (!current) return;
				const next = appendAskAssistantMessage(current, {
					content,
					agentSessionId: runtimeSessionId,
					sources,
				});
				await writePdfAskThread(paperAbsPath, next);
			} catch {
				// Ask card persistence is best-effort; chat already settled.
			}
		}),
	);
}

/** Each WebView owns its pending PDF threads and Agent runtime. */
export function registerPdfTurnFinalizers(): () => void {
	const offTrace = registerAgentTurnFinalizer(finalizePdfVisualTraces);
	const offAsk = registerAgentTurnFinalizer(finalizePdfAskThreads);
	return () => {
		offTrace();
		offAsk();
	};
}
