/**
 * Tier-3 Sonner toast sink registered onto Tier-1 `@/lib/platform/notify`.
 * Keeps `sonner` completely out of `src/lib/**`.
 */

import { toast } from "sonner";
import {
	type NotifySinkPayload,
	registerNotifySink,
} from "@/lib/platform/notify";

function showToast(payload: NotifySinkPayload): string | number {
	const options = {
		description: payload.description,
		id: payload.id,
		duration: payload.duration,
		action: payload.action,
		cancel: payload.cancel,
		classNames: payload.classNames,
	};
	switch (payload.kind) {
		case "error":
			return toast.error(payload.message, options);
		case "warning":
			return toast.warning(payload.message, options);
		case "success":
			return toast.success(payload.message, options);
		case "info":
			return toast.info(payload.message, options);
		default:
			return toast(payload.message, options);
	}
}

export function initNotifySink(): void {
	registerNotifySink({
		show: showToast,
		dismiss: (id) => toast.dismiss(id),
	});
}
