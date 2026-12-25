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
 * `path` is absolute (typically the project root `.tex` in `TexProjectView`,
 * or a standalone `.bib` in `TextEditor`).
 */
export function useWritingCitationAudit(
	path: string,
	active: boolean,
): string | null {
	const vaultPath = useVaultStore((state) => state.vaultPath);
	const [resolved, setResolved] = useState<{
		vaultPath: string;
		texPath: string | null;
	} | null>(null);
	const source = isTexPath(path) || /\.bib$/i.test(path);

	useEffect(() => {
		if (!vaultPath) {
			resetCitationAuditStore();
			setResolved(null);
			return;
		}
		if (!source || !active) return;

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
				// Standalone `.bib` (or `.tex` outside `thesis/` opened directly).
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
	}, [vaultPath, path, source, active]);

	const texPath =
		active && source && resolved && resolved.vaultPath === vaultPath
			? resolved.texPath
			: null;

	useEffect(() => {
		if (!active || !source || !vaultPath) return;
		// Wait until resolution settles for the active vault instead of wiping
		// the store synchronously on every file switch inside the same project.
		if (!resolved || resolved.vaultPath !== vaultPath) return;
		bindCitationAudit(vaultPath, resolved.texPath);
	}, [vaultPath, resolved, active, source]);

	// Replaying subscription: a remount mid-run still shows the running job, and
	// a settle re-reads the sidecar the runner just wrote.
	useEffect(() => {
		if (!active || !texPath) return;
		return subscribeJobs((job) => {
			if (trackCitationAuditJob(job)) void refreshCitationAudit();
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

/** Read the shared audit snapshot when it matches `rootFile` (absolute path). */
export function useCitationAuditSnapshot(rootFile: string) {
	const vaultPath = useVaultStore((state) => state.vaultPath);
	const audit = useStore(citationAuditStore, (state) => state.audit);
	if (!vaultPath || !audit) return null;
	const root = vaultRelativePath(vaultPath, rootFile);
	return root &&
		normalizePath(root).toLowerCase() ===
			normalizePath(audit.texPath).toLowerCase()
		? audit
		: null;
}
