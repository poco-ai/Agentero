import { useEffect } from "react";
import { commands } from "@/generated/bindings";
import { useSettings } from "@/hooks/use-app-stores";
import i18n from "@/i18n";
import { callCommandResult } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { isTauri } from "@/lib/platform/tauri";

const CHECK_INTERVAL = 24 * 60 * 60 * 1000;

/** Check saved gateway credentials at most once a day while the app is open. */
export function useInstitutionProxyHealth(): void {
	const prefix = useSettings((s) => s.institutionProxyPrefix);
	const cookie = useSettings((s) => s.institutionProxyCookie);
	const kind = useSettings((s) => s.institutionProxyType);

	useEffect(() => {
		// CARSI sessions are per publisher and lapse independently; "no session
		// yet" is normal there, so a daily auth_required probe would only cry
		// wolf. Publisher state is surfaced on demand in the CARSI settings rows.
		if (!isTauri() || kind === "carsi" || !prefix || !cookie) return;
		let cancelled = false;
		let checking = false;
		const key = `${STORAGE_KEYS.institutionProxyCheckedPrefix}${prefix}`;
		const check = async () => {
			if (
				checking ||
				Date.now() - Number(localStorage.getItem(key) || 0) < CHECK_INTERVAL
			)
				return;
			checking = true;
			localStorage.setItem(key, String(Date.now()));
			try {
				const result = await callCommandResult(() =>
					commands.institutionProxyProbe(null),
				);
				if (
					!cancelled &&
					result.status === "error" &&
					result.error.code === "institution_proxy_auth_required"
				) {
					notifyError(
						i18n.t("settings:general.institutionProxy.cookieExpired"),
					);
				}
			} catch {
				// Network outages do not imply an expired login session.
			} finally {
				checking = false;
			}
		};
		const initial = window.setTimeout(() => void check(), 10_000);
		const interval = window.setInterval(() => void check(), 60 * 60 * 1000);
		return () => {
			cancelled = true;
			window.clearTimeout(initial);
			window.clearInterval(interval);
		};
	}, [kind, prefix, cookie]);
}
