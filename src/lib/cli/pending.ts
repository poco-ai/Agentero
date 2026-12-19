import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";
import type { SafeDisposer } from "@/lib/platform/tauri-events";

/**
 * Events are wake-ups. Only Host deliveries carry authority to dispatch.
 * Keep the ack across failed IPC calls so a retry cannot repeat a split.
 */
export function listenPending<T>(
	subscribe: (wake: () => void) => SafeDisposer,
	next: (ack: string | null) => Promise<{ id: string; payload: T } | null>,
	handle: (value: T) => Promise<void | boolean>,
): () => void {
	let stopped = false;
	let ready = false;
	let running = false;
	let requested = false;
	let ack: string | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let retries = 0;

	async function drain() {
		running = true;
		try {
			while (!stopped || ack) {
				requested = false;
				const delivery = await next(ack);
				ack = null;
				if (stopped) return;
				if (!delivery) {
					if (!requested) return;
					continue;
				}
				// A cancelled switch or a handled failure waits for the next explicit wake.
				if ((await handle(delivery.payload)) === false) {
					if (requested) continue;
					return;
				}
				ack = delivery.id;
				retries = 0;
			}
		} catch (error) {
			if (stopped) return;
			if (retries++ === 0) notifyError(errorText(error));
			if (retries <= 3) timer = setTimeout(wake, 1000 * retries);
		} finally {
			running = false;
		}
	}

	function wake() {
		if (stopped || !ready) return;
		clearTimeout(timer);
		if (running) requested = true;
		else void drain();
	}

	const dispose = subscribe(wake);
	void dispose.ready.then(
		() => {
			ready = true;
			wake();
		},
		(error) => {
			if (!stopped) notifyError(errorText(error));
		},
	);
	return () => {
		stopped = true;
		clearTimeout(timer);
		dispose();
	};
}
