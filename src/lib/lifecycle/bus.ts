import { errorText } from "@/lib/core/error";
import type {
	FactLifecycleEvent,
	LifecycleEvent,
	LifecycleEventMap,
	ScopedLifecycleEvent,
} from "@/lib/lifecycle/events";
import { logger } from "@/lib/platform/logger";

export type Teardown = () => void;

type ScopedHandler<E extends ScopedLifecycleEvent> = (
	payload: LifecycleEventMap[E],
) => Teardown | void | Promise<Teardown | undefined> | Promise<void>;

type FactHandler<E extends FactLifecycleEvent> = (
	payload: LifecycleEventMap[E],
) => void | Promise<void>;

/** One active teardown produced by a single `emitScoped` invocation for one handler. */
type ActiveTeardown = {
	teardown: Teardown | null;
};

/**
 * One `on()` call. Identity lives on the record rather than the handler so the
 * same function registered twice disposes and tears down independently.
 * Teardowns are tracked per-scope in a `Set` so overlapping `emitScoped` calls
 * never overwrite each other's cleanup.
 */
type Registration = {
	run: (payload: unknown) => unknown;
	teardowns: Set<ActiveTeardown>;
	disposed: boolean;
};

const registrations = new Map<LifecycleEvent, Registration[]>();

/**
 * Serializes scoped setup/teardown per event. Setup is async, so without this a
 * fast switch could tear down the new scope or leak the old one: the emitter
 * releases scope A synchronously while A's handlers are still running, and B's
 * setup would otherwise race it.
 */
const scopeChains = new Map<ScopedLifecycleEvent, Promise<void>>();

function enqueueScoped(
	event: ScopedLifecycleEvent,
	task: () => Promise<void>,
): void {
	const prev = scopeChains.get(event) ?? Promise.resolve();
	const next = prev.then(task, task).catch(() => undefined);
	scopeChains.set(event, next);
}

function runTeardownEntry(
	event: LifecycleEvent,
	record: Registration,
	entry: ActiveTeardown,
): void {
	record.teardowns.delete(entry);
	const teardown = entry.teardown;
	entry.teardown = null;
	if (!teardown) return;
	try {
		teardown();
	} catch (e) {
		logger.error(`lifecycle teardown failed event=${event}`, {
			error: errorText(e),
		});
	}
}

export function on<E extends ScopedLifecycleEvent>(
	event: E,
	handler: ScopedHandler<E>,
): () => void;
export function on<E extends FactLifecycleEvent>(
	event: E,
	handler: FactHandler<E>,
): () => void;
export function on(
	event: LifecycleEvent,
	handler: (payload: never) => unknown,
): () => void {
	const record: Registration = {
		run: handler as (payload: unknown) => unknown,
		teardowns: new Set(),
		disposed: false,
	};
	const list = registrations.get(event) ?? [];
	list.push(record);
	registrations.set(event, list);
	return () => {
		if (record.disposed) return;
		record.disposed = true;
		const current = registrations.get(event);
		const idx = current?.indexOf(record) ?? -1;
		if (current && idx >= 0) current.splice(idx, 1);
		for (const entry of [...record.teardowns].reverse()) {
			runTeardownEntry(event, record, entry);
		}
	};
}

/** Handlers run serially in registration order; ordering constraints are
 *  expressed by registration order, not priorities. */
export async function emit<E extends FactLifecycleEvent>(
	event: E,
	payload: LifecycleEventMap[E],
): Promise<void> {
	for (const record of [...(registrations.get(event) ?? [])]) {
		if (record.disposed) continue;
		try {
			await record.run(payload);
		} catch (e) {
			logger.error(`lifecycle handler failed event=${event}`, {
				error: errorText(e),
			});
		}
	}
}

/**
 * Open a scope: run handlers in registration order and return the release
 * function, which tears their cleanups down in reverse order.
 *
 * Returns synchronously so callers can hand it straight to a React effect
 * cleanup. Release is queued on the same chain as setup, so calling it before
 * setup finishes still tears down in the right order. Idempotent.
 */
export function emitScoped<E extends ScopedLifecycleEvent>(
	event: E,
	payload: LifecycleEventMap[E],
): Teardown {
	const scope: Array<{ record: Registration; entry: ActiveTeardown }> = [];
	let released = false;
	enqueueScoped(event, async () => {
		// Released before setup got a turn (StrictMode mount/unmount): nobody
		// holds this scope, so skip the work instead of undoing it.
		if (released) return;
		for (const record of [...(registrations.get(event) ?? [])]) {
			// Released while an earlier handler was setting up: this scope is gone,
			// so later handlers skip setup entirely instead of running then undoing.
			if (released) break;
			if (record.disposed) continue;
			let result: unknown;
			try {
				result = await record.run(payload);
			} catch (e) {
				logger.error(`lifecycle handler failed event=${event}`, {
					error: errorText(e),
				});
				continue;
			}
			if (typeof result !== "function") continue;
			const entry: ActiveTeardown = { teardown: result as Teardown };
			// Released or disposed while this handler was running: undo it now,
			// since nothing will come back for it later.
			if (released || record.disposed) {
				runTeardownEntry(event, record, entry);
				continue;
			}
			record.teardowns.add(entry);
			scope.push({ record, entry });
		}
	});
	return () => {
		if (released) return;
		released = true;
		enqueueScoped(event, async () => {
			for (const { record, entry } of [...scope].reverse()) {
				runTeardownEntry(event, record, entry);
			}
			scope.length = 0;
		});
	};
}
