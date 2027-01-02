import { STORAGE_KEYS } from "@/lib/platform/storage-registry";

// Scope by host + vault. Drafts remain available while the Agent list is
// loading; conversation pointers also include the backend to avoid cross-talk.
const prefix = (scope: string) => `${STORAGE_KEYS.mobileAgentPrefix}${scope}:`;
export function agentStorage(scope: string) {
	const key = prefix(scope);
	return {
		read(name: string) {
			try {
				return localStorage.getItem(key + name);
			} catch {
				return null;
			}
		},
		save(name: string, value: string | null) {
			try {
				if (value) localStorage.setItem(key + name, value);
				else localStorage.removeItem(key + name);
				return true;
			} catch {
				return false;
			}
		},
	};
}

export function clearMobileAgentStorage(scope: string, preserveDrafts = false) {
	const namespace = prefix(scope);
	try {
		for (const key of Object.keys(localStorage)) {
			if (!key.startsWith(namespace)) continue;
			const name = key.slice(namespace.length);
			if (preserveDrafts && (name === "draft" || name.startsWith("draft:")))
				continue;
			localStorage.removeItem(key);
		}
	} catch {
		/* Storage unavailable. */
	}
}
