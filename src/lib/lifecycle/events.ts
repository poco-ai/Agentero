import type {
	AgentRegistryChangedEvent,
	JobCompletedEvent_Deserialize,
	JobFailedEvent_Deserialize,
	PaperAssetsReadyEvent,
	PaperImportedEvent,
	PaperRenamedEventPayload,
	WindowClosedEvent_Deserialize,
} from "@/generated/bindings";

export type {
	AgentRegistryChangedEvent,
	JobCompletedEvent_Deserialize,
	JobFailedEvent_Deserialize,
	PaperAssetsReadyEvent,
	PaperImportedEvent,
	PaperRenamedEventPayload,
	WindowClosedEvent_Deserialize,
};

export type LifecycleEventMap = {
	"vault:opened": { vaultId: string; timestamp: number };
	/** Host-emitted; payload matches `WindowClosedEvent_Deserialize` (no timestamp). */
	"window:closed": WindowClosedEvent_Deserialize;
	"paper:imported": PaperImportedEvent;
	"paper:assets-ready": PaperAssetsReadyEvent;
	/** Deferred recognition renamed a paper folder or merged it into an existing entry. */
	"paper:renamed": PaperRenamedEventPayload;
	"paper:opened": { paperId: string; timestamp: number };
	/**
	 * Host-emitted terminal job fact; `job:completed` / `job:failed` share this
	 * generated wire payload. `paperId` / `error` are omitted when unset.
	 */
	"job:completed": JobCompletedEvent_Deserialize;
	"job:failed": JobFailedEvent_Deserialize;
	/** Host-emitted after any agent registry mutation (probe/install/default). */
	"agent:registry-changed": AgentRegistryChangedEvent;
};

export type LifecycleEvent = keyof LifecycleEventMap;

/**
 * Events with a lifetime. Handlers may return a teardown, run when the emitter
 * releases the scope (see `emitScoped`). Re-emitting does NOT imply teardown:
 * the emitter owns the scope, so React effect cleanup drives it.
 */
export type ScopedLifecycleEvent = "vault:opened";

/** One-shot facts. Any value a handler returns is ignored — no teardown slot. */
export type FactLifecycleEvent = Exclude<LifecycleEvent, ScopedLifecycleEvent>;
