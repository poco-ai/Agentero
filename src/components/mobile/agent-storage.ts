// Scope by host + vault. Drafts remain available while the Agent list is
// loading; conversation pointers also include the backend to avoid cross-talk.
const prefix = (scope: string) => `agentero-mobile-agent:${scope}:`;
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

export function clearMobileAgentStorage(scope: string) {
	try {
		for (const key of Object.keys(localStorage))
			if (key.startsWith(prefix(scope))) localStorage.removeItem(key);
	} catch {
		/* Storage unavailable. */
	}
}
