import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";
import {
	displayTranslateError,
	isTranslateUpstreamError,
} from "@/lib/translate";

type Task<T> =
	| { status: "idle" | "running" }
	| { status: "failed"; message: string }
	| { status: "ready"; result: T };

/** A reader action belongs to the mounted forum. Refresh and Back both
 * unmount the content, so late replies cannot populate the next discussion. */
export function useOpenReviewTask<T>(kind: "guide" | "translate") {
	const { t, i18n } = useTranslation("sidebar", {
		keyPrefix: "paperInfo.reviews",
	});
	const [task, setTask] = useState<Task<T>>({ status: "idle" });
	const active = useRef<AbortController | null>(null);
	const stop = useCallback(() => {
		active.current?.abort();
		active.current = null;
		setTask({ status: "idle" });
	}, []);

	// Closing a webview need not unmount React. Also leave a restored page
	// ready for a new request if the previous one was interrupted.
	useEffect(() => {
		const onPageHide = () => {
			if (active.current) stop();
		};
		window.addEventListener("pagehide", onPageHide);
		return () => {
			window.removeEventListener("pagehide", onPageHide);
			active.current?.abort();
		};
	}, [stop]);

	function failureMessage(error: unknown) {
		// Agent and provider errors can contain prompt fragments or request
		// details. Keep actionable local messages without echoing raw errors.
		const raw = errorText(error);
		const noAgent = i18n.t(
			kind === "guide"
				? "viewer:pdfAsk.noAgent"
				: "viewer:selection.translateNoAgent",
		);
		if (raw === noAgent) return noAgent;
		if (kind === "guide") return t("guideFailed");
		if (!isTranslateUpstreamError(raw)) {
			const translated = displayTranslateError(raw);
			if (translated !== raw) return translated;
		}
		return t("translateFailed");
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
			if (!controller.signal.aborted) {
				const message = failureMessage(error);
				setTask({ status: "failed", message });
				notifyError(message);
			}
		} finally {
			if (active.current === controller) active.current = null;
		}
	}
	return { task, run, stop };
}
