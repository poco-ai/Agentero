import { useEffect, useRef, useState } from "react";
import { errorText } from "@/lib/core/error";

type Task<T> =
	| { status: "idle" | "running" }
	| { status: "failed"; message: string }
	| { status: "ready"; result: T };

/** A reader action belongs to the mounted forum. Refresh and Back both
 * unmount the content, so late replies cannot populate the next discussion. */
export function useOpenReviewTask<T>() {
	const [task, setTask] = useState<Task<T>>({ status: "idle" });
	const active = useRef<AbortController | null>(null);
	useEffect(() => () => active.current?.abort(), []);

	function stop() {
		active.current?.abort();
		active.current = null;
		setTask({ status: "idle" });
	}

	async function run(work: (signal: AbortSignal) => Promise<T>) {
		if (active.current) return;
		const controller = new AbortController();
		active.current = controller;
		setTask({ status: "running" });
		try {
			const result = await work(controller.signal);
			if (!controller.signal.aborted) setTask({ status: "ready", result });
		} catch (error) {
			if (!controller.signal.aborted)
				setTask({ status: "failed", message: errorText(error) });
		} finally {
			if (active.current === controller) active.current = null;
		}
	}
	return { task, run, stop };
}
