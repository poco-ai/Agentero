/**
 * Observer hook for external domains (e.g. PDF visual traces & ask threads)
 * to finalize sidecar state when an Agent turn settles, without `lib/agent`
 * importing `lib/pdf/*`.
 */

export type AgentTurnFinalizationOutcome =
	| {
			kind: "completed";
			providerSessionId?: string | null;
			answerSnapshot?: string;
			sources?: string[];
	  }
	| {
			kind: "failed";
			error: string;
			providerSessionId?: string | null;
			answerSnapshot?: string;
	  };

export type AgentTurnFinalizer = (
	runtimeSessionId: string,
	outcome: AgentTurnFinalizationOutcome,
) => void | Promise<void>;

const finalizers = new Set<AgentTurnFinalizer>();

/** Register a turn finalizer; returns an unsubscribe disposer. */
export function registerAgentTurnFinalizer(
	finalizer: AgentTurnFinalizer,
): () => void {
	finalizers.add(finalizer);
	return () => {
		finalizers.delete(finalizer);
	};
}

/** Notify all registered finalizers (best-effort; errors are isolated). */
export async function notifyAgentTurnFinalized(
	runtimeSessionId: string,
	outcome: AgentTurnFinalizationOutcome,
): Promise<void> {
	if (finalizers.size === 0) return;
	await Promise.all(
		[...finalizers].map(async (finalizer) => {
			try {
				await finalizer(runtimeSessionId, outcome);
			} catch {
				// Sidecar persistence is best-effort; chat already settled.
			}
		}),
	);
}

/** Test helper — clear all registered turn finalizers between cases. */
export function resetAgentTurnFinalizersForTests(): void {
	finalizers.clear();
}
