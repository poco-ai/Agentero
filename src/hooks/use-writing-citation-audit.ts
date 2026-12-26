import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { useVaultStore } from "@/hooks/use-app-stores";
import { normalizePath, normalizeRelPath } from "@/lib/core/path";
import { subscribeJobs } from "@/lib/jobs/job-store";
import { subscribeTexProjectChanges } from "@/lib/tex/project-index";
import { vaultRelativePath } from "@/lib/vault/path";
import { isTexPath } from "@/lib/workspace/viewer";
import {
	bindCitationAudit,
	citationAuditStore,
	refreshCitationAudit,
	resetCitationAuditStore,
	trackCitationAuditJob,
	type WritingAudit,
} from "@/lib/writing/citation-audit";
import { resolveWritingTarget } from "@/lib/writing/project-target";

const CHANGE_REFRESH_DEBOUNCE_MS = 250;

function pathTouchesAuditTarget(
	vaultPath: string,
	changedPath: string,
	texPath: string,
	projectPath: string,
): boolean {
	const rel = vaultRelativePath(vaultPath, changedPath);
	if (!rel) return false;
	const norm = normalizeRelPath(rel).toLowerCase();
	if (!/\.(?:tex|ltx|bib)$/i.test(norm)) return false;
	const target = normalizeRelPath(texPath).toLowerCase();
	if (norm === target) return true;
	const project = normalizeRelPath(projectPath).toLowerCase();
	return project ? norm.startsWith(`${project}/`) : !norm.includes("/");
}

/**
 * Bind the shared citation audit to the writing project (or standalone `.bib`)
 * that owns `path`, so the panel, CodeMirror lint squiggles, and Problems
 * popover read one snapshot across file switches.
 *
 * `path` is absolute. Pass `{ resolvedRoot: true }` when the caller (e.g.
 * `TexProjectView`) already holds the resolved root `.tex` path so binding
 * happens synchronously with zero flicker.
 */
export function useWritingCitationAudit(
	path: string,
	active: boolean,
	options?: { resolvedRoot?: boolean },
): string | null {
	const vaultPath = useVaultStore((state) => state.vaultPath);
	const resolvedRoot = Boolean(options?.resolvedRoot);
	const [resolved, setResolved] = useState<{
		vaultPath: string;
		texPath: string | null;
	} | null>(null);
	const source = isTexPath(path) || /\.bib$/i.test(path);
	const directRel =
		resolvedRoot && vaultPath && source
			? vaultRelativePath(vaultPath, path)
			: null;

	useEffect(() => {
		if (!vaultPath) {
			resetCitationAuditStore();
			setResolved(null);
			return;
		}
		if (resolvedRoot || !source || !active) return;

		let cancelled = false;
		void resolveWritingTarget(vaultPath, path)
			.then((target) => {
				if (cancelled) return;
				if (target) {
					setResolved({
						vaultPath,
						texPath: vaultRelativePath(vaultPath, target.root),
					});
					return;
				}
				const rel = /\.bib$/i.test(path)
					? vaultRelativePath(vaultPath, path)
					: null;
				setResolved({ vaultPath, texPath: rel });
			})
			.catch(() => {
				if (cancelled) return;
				const rel = /\.bib$/i.test(path)
					? vaultRelativePath(vaultPath, path)
					: null;
				setResolved({ vaultPath, texPath: rel });
			});
		return () => {
			cancelled = true;
		};
	}, [vaultPath, path, source, active, resolvedRoot]);

	const texPath =
		active && source
			? resolvedRoot
				? directRel
				: resolved && resolved.vaultPath === vaultPath
					? resolved.texPath
					: null
			: null;

	useEffect(() => {
		if (!active || !source || !vaultPath) return;
		if (resolvedRoot) {
			bindCitationAudit(vaultPath, directRel);
			return;
		}
		if (!resolved || resolved.vaultPath !== vaultPath) return;
		bindCitationAudit(vaultPath, resolved.texPath);
	}, [vaultPath, resolvedRoot, directRel, resolved, active, source]);

	// Replaying subscription: a remount mid-run still shows the running job,
	// periodic progress updates pull incrementally flushed verdicts live, and
	// a settle performs the final refresh.
	useEffect(() => {
		if (!active || !texPath) return;
		let lastLiveRefreshAt = 0;
		return subscribeJobs((job) => {
			const settled = trackCitationAuditJob(job);
			if (settled) {
				lastLiveRefreshAt = Date.now();
				void refreshCitationAudit();
				return;
			}
			if (
				job.kind === "citationCheck" &&
				job.state === "running" &&
				typeof job.progress === "number" &&
				job.progress > 0 &&
				Date.now() - lastLiveRefreshAt >= 1800
			) {
				lastLiveRefreshAt = Date.now();
				void refreshCitationAudit();
			}
		});
	}, [active, texPath]);

	// Keep local hygiene (`missing-key`, `duplicate-key`, `unused-entry`) and
	// `.bib` entries fresh whenever a project `.tex`/`.bib` file is saved or
	// edited via citation insertion.
	useEffect(() => {
		if (!active || !vaultPath || !texPath) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const unsubscribe = subscribeTexProjectChanges((paths) => {
			const projectPath =
				citationAuditStore.getState().audit?.projectPath ??
				texPath.replace(/\/[^/]+$/, "");
			const relevant = paths.some((changed) =>
				pathTouchesAuditTarget(vaultPath, changed, texPath, projectPath),
			);
			if (!relevant) return;
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				void refreshCitationAudit();
			}, CHANGE_REFRESH_DEBOUNCE_MS);
		});
		return () => {
			if (timer) clearTimeout(timer);
			unsubscribe();
		};
	}, [active, vaultPath, texPath]);

	return texPath;
}

/** Read the shared audit snapshot + running flag strictly for `rootFile`. */
export function useCitationAuditState(rootFile: string): {
	audit: WritingAudit | null;
	running: boolean;
} {
	const vaultPath = useVaultStore((state) => state.vaultPath);
	const texPath = useStore(citationAuditStore, (state) => state.texPath);
	const audit = useStore(citationAuditStore, (state) => state.audit);
	const running = useStore(citationAuditStore, (state) =>
		Boolean(state.checkJob),
	);
	if (!vaultPath || !texPath) return { audit: null, running: false };
	const root = vaultRelativePath(vaultPath, rootFile);
	if (!root) return { audit: null, running: false };
	const rootKey = normalizePath(root).toLowerCase();
	const matchesTarget = normalizePath(texPath).toLowerCase() === rootKey;
	const matchesAudit =
		audit && normalizePath(audit.texPath).toLowerCase() === rootKey
			? audit
			: null;
	return {
		audit: matchesAudit,
		running: matchesTarget && running,
	};
}

/** Read the shared audit snapshot when it matches `rootFile` (absolute path). */
export function useCitationAuditSnapshot(rootFile: string) {
	return useCitationAuditState(rootFile).audit;
}
