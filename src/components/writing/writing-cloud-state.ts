/**
 * Lightweight React context and reader hooks for collaborative writing sessions.
 *
 * Kept separate from `writing-cloud-context.tsx` so `DocView` can read active
 * session state without statically pulling `yjs`, `@hocuspocus/provider`, or
 * auth clients into non-writing views and document popouts.
 */

import { createContext, useContext, useSyncExternalStore } from "react";
import { vaultRelativePath } from "@/lib/vault/path";
import type { WritingCheckoutSession } from "@/lib/writing/cloud/session";

export const CloudWritingContext = createContext<{
	session: WritingCheckoutSession | null;
	pending: boolean;
}>({ session: null, pending: false });

const emptySubscribe = () => () => {};
const emptySnapshot = () => null;

export function useWritingCloudContext() {
	const { session, pending } = useContext(CloudWritingContext);
	const state = useSyncExternalStore(
		session?.subscribe ?? emptySubscribe,
		session?.getSnapshot ?? emptySnapshot,
	);
	return { session, state, pending };
}

export function useSharedWritingEditor(path: string) {
	const { session, state, pending } = useWritingCloudContext();
	if (!session || !state) return { session: null, shared: null, pending };
	const relative = vaultRelativePath(session.rootDirectory, path);
	const text = relative ? session.textAt(relative) : null;
	return {
		session,
		pending: false,
		shared: text
			? {
					text,
					awareness: session.awareness,
					readOnly: state.role === "viewer" || state.status === "denied",
					flush: session.flush,
				}
			: null,
	};
}
