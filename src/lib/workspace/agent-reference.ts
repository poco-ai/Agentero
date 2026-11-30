/**
 * One path normalization for Agent-authored references.
 *
 * Chat links can arrive as Vault-relative paths, Vault-rooted paths with a
 * leading `/`, or absolute paths inside the open Vault. Resolve all of them
 * to a destination-neutral reference; each surface then picks its own viewer
 * (main workspace or sidebar tab) without re-parsing the href.
 */

import {
	cleanCitationHref,
	rewriteCitationHrefToPdf,
	splitCitationHref,
} from "@/lib/agent/citation-href";
import { normalizePath } from "@/lib/core/path";

export type ResolvedAgentReference =
	| { kind: "web"; href: string }
	| { kind: "evidence"; href: string }
	| {
			kind: "vault";
			vaultRelPath: string;
			fragment: string;
			href: string;
	  };

function isWindowsAbsolute(path: string): boolean {
	return /^[a-z]:\//i.test(path);
}

/**
 * Vault-relative path for a reference, or null when it leaves the Vault.
 * A leading `/` without the Vault prefix is Agent shorthand for a
 * Vault-rooted path, not an unrelated host absolute path.
 */
export function vaultRelativeReference(
	vault: string | null | undefined,
	path: string,
): string | null {
	const root = vault ? normalizePath(vault) : "";
	const windowsRoot = Boolean(
		root && (isWindowsAbsolute(root) || root.startsWith("//")),
	);
	let relative = normalizePath(path);
	if (!relative) return null;

	const absolute =
		relative.startsWith("/") ||
		isWindowsAbsolute(relative) ||
		relative.startsWith("remote:");
	if (absolute) {
		const prefix = root ? `${root}/` : "";
		const underRoot = Boolean(
			root &&
				(windowsRoot
					? relative.toLowerCase().startsWith(prefix.toLowerCase())
					: relative.startsWith(prefix)),
		);
		if (underRoot) {
			relative = relative.slice(prefix.length);
		} else if (relative.startsWith("/") && !relative.startsWith("//")) {
			relative = relative.replace(/^\/+/, "");
		} else {
			return null;
		}
	}

	if (/^[a-z][a-z0-9+.-]*:/i.test(relative) || relative.includes("\0"))
		return null;

	const parts: string[] = [];
	for (const part of relative.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (!parts.length) return null;
			parts.pop();
		} else parts.push(part);
	}
	return parts.join("/") || null;
}

export function resolveAgentReference(
	source: string,
	vault?: string | null,
): ResolvedAgentReference | null {
	const href = rewriteCitationHrefToPdf(cleanCitationHref(source));
	if (!href) return null;
	if (/^https?:\/\//i.test(href)) return { kind: "web", href };
	if (href.startsWith("agentero://cite/")) return { kind: "evidence", href };

	const { path, fragment } = splitCitationHref(href);
	const vaultRelPath = vaultRelativeReference(
		vault,
		path.replace(/(\.html?)\?.*$/i, "$1"),
	);
	if (!vaultRelPath) return null;
	return {
		kind: "vault",
		vaultRelPath,
		fragment,
		href: fragment ? `${vaultRelPath}#${fragment}` : vaultRelPath,
	};
}
