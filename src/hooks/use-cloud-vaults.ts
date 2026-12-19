import { useCallback, useEffect, useRef, useState } from "react";
import { onAuthenticated, onSignedOut } from "tauri-plugin-better-auth/client";
import { authClient } from "@/lib/account/client";
import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import { errorMessage, notifyError } from "@/lib/platform/notify";
import {
	type CloudVaultItem,
	listAccountCloudVaults,
} from "@/lib/sync/cloud-vaults";

export function useAccountCloudVaults(enabled: boolean): {
	signedIn: boolean;
	loading: boolean;
	vaults: CloudVaultItem[];
	refresh: () => Promise<void>;
} {
	const active = enabled && isTauri() && accountSurfaceEnabled;
	const [signedIn, setSignedIn] = useState(false);
	const [loading, setLoading] = useState(false);
	const [vaults, setVaults] = useState<CloudVaultItem[]>([]);
	const requestSeq = useRef(0);
	const mountedRef = useRef(true);

	const load = useCallback(
		async (manual: boolean) => {
			if (!active) return;
			const seq = ++requestSeq.current;
			setLoading(true);
			try {
				const sessionResult = await authClient.getSession();
				if (!mountedRef.current || seq !== requestSeq.current) return;
				const session = sessionResult.data?.session;
				if (!session) {
					setSignedIn(false);
					setVaults([]);
					return;
				}
				setSignedIn(true);
				const list = await listAccountCloudVaults(
					session.activeOrganizationId ?? "",
				);
				if (!mountedRef.current || seq !== requestSeq.current) return;
				setVaults(list);
			} catch (error) {
				if (!mountedRef.current || seq !== requestSeq.current) return;
				if (manual) notifyError(errorMessage(error));
			} finally {
				if (mountedRef.current && seq === requestSeq.current) {
					setLoading(false);
				}
			}
		},
		[active],
	);

	useEffect(() => {
		mountedRef.current = true;
		if (!active) {
			setSignedIn(false);
			setLoading(false);
			setVaults([]);
			return () => {
				mountedRef.current = false;
			};
		}
		void load(false);
		const offs = [
			toSafeDisposer(
				onAuthenticated(() => {
					void load(false);
				}),
			),
			toSafeDisposer(
				onSignedOut(() => {
					requestSeq.current++;
					setSignedIn(false);
					setLoading(false);
					setVaults([]);
				}),
			),
		];
		return () => {
			mountedRef.current = false;
			requestSeq.current++;
			for (const off of offs) off();
		};
	}, [active, load]);

	const refresh = useCallback(() => load(true), [load]);

	return { signedIn, loading, vaults, refresh };
}
