import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";
import { OVERLAY_PRIORITY } from "@/lib/shell/overlay-stack";

/** The same request owns its buttons, keyboard cancellation and async completion. */
export function useAgentResponse<T>({
	id,
	onRespond,
	onResolved,
	disabled = false,
	modal = false,
	cancellable = true,
}: {
	id: string | null;
	onRespond: (value: T | null) => Promise<boolean>;
	onResolved?: () => void;
	disabled?: boolean;
	modal?: boolean;
	cancellable?: boolean;
}) {
	const { t } = useTranslation("agent");
	const [status, setStatus] = useState<"sending" | "sent" | "failed" | null>(
		null,
	);
	const current = useRef<{ id: string; locked: boolean } | null>(null);
	useLayoutEffect(() => {
		current.current = id ? { id, locked: false } : null;
		setStatus(null);
		return () => {
			current.current = null;
		};
	}, [id]);

	async function respond(value: T | null) {
		const request = current.current;
		if (!request || request.id !== id || request.locked || disabled) return;
		request.locked = true;
		setStatus("sending");
		try {
			const accepted = await onRespond(value);
			// A replacement request may have arrived while IPC was in flight.
			if (current.current !== request) return;
			if (accepted) {
				setStatus("sent");
				onResolved?.();
				return;
			}
		} catch (error) {
			if (current.current !== request) return;
			notifyError(t("messages.responseFailed"), {
				description: errorText(error),
			});
		}
		request.locked = false;
		setStatus("failed");
	}

	useOverlayRegistration(
		id ?? "",
		Boolean(id && cancellable),
		() => {
			void respond(null);
			// Keep the entry until success so Escape can retry a failed cancellation.
			return false;
		},
		{
			modal,
			priority: modal ? OVERLAY_PRIORITY.overlay : OVERLAY_PRIORITY.control,
		},
	);

	return {
		respond,
		busy: disabled || status === "sending" || status === "sent",
		status,
	};
}
