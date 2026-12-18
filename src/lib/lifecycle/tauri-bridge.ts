import { events } from "@/lib/core/bindings";
import { logger } from "@/lib/core/logger";
import { isTauri } from "@/lib/core/tauri";
import {
	type TypedEventBinding,
	toSafeDisposer,
} from "@/lib/core/tauri-events";
import { emit } from "@/lib/lifecycle/bus";
import type {
	FactLifecycleEvent,
	LifecycleEventMap,
} from "@/lib/lifecycle/events";
import { createDisposableScope } from "@/lib/lifecycle/scope";

function connect() {
	const scope = createDisposableScope();
	function forward<E extends FactLifecycleEvent>(
		wire: TypedEventBinding<LifecycleEventMap[E]>,
		event: E,
	) {
		const pending = wire.listen(({ payload }) => {
			if (scope.isActive()) void emit(event, payload);
		});
		void pending.catch((error) =>
			logger.warn("Lifecycle subscription failed", {
				event,
				error: String(error),
			}),
		);
		scope.onDispose(toSafeDisposer(pending));
	}
	forward(events.windowClosed, "window:closed");
	forward(events.paperImported, "paper:imported");
	forward(events.paperAssetsReady, "paper:assets-ready");
	forward(events.paperRenamed, "paper:renamed");
	forward(events.jobCompleted, "job:completed");
	forward(events.jobFailed, "job:failed");
	forward(events.agentRegistryChanged, "agent:registry-changed");
	return scope;
}

let bridge: ReturnType<typeof connect> | undefined;
let consumers = 0;

/** A failed or late listen must not prevent the other listeners from detaching. */
export function initLifecycleBridge(): () => void {
	if (!isTauri()) return () => undefined;
	bridge ??= connect();
	consumers++;
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		if (--consumers === 0) {
			bridge?.dispose();
			bridge = undefined;
		}
	};
}
