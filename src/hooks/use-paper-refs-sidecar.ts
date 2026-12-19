import { useEffect, useRef, useState } from "react";
import { matchesVault } from "@/lib/core/path";
import { subscribeLiveJobs } from "@/lib/jobs/job-store";
import { type CiteSidecar, loadPaperRefsReadOnly } from "@/lib/paper/refs";

const normPaperPath = (p: string | null | undefined) =>
	(p ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

type SidecarListener = (
	vaultPath: string,
	paperPath: string,
	sidecar: CiteSidecar | null,
) => void;

const sidecarListeners = new Set<SidecarListener>();

/**
 * Notify all mounted `usePaperRefsSidecar` hooks (References panel + PDF hover
 * cards) when a paper's reference sidecar is freshly re-parsed or updated.
 */
export function broadcastPaperRefsSidecar(
	vaultPath: string,
	paperPath: string,
	sidecar: CiteSidecar | null,
): void {
	for (const listener of sidecarListeners) {
		listener(vaultPath, paperPath, sidecar);
	}
}

/**
 * Read-only reference sidecar for a paper, reloaded when its ParseRefs
 * backfill job settles. Shared by the References panel and the PDF citation
 * hover preview (both need the same sidecar; JobCenter dedups the parse).
 */
export function usePaperRefsSidecar(
	vaultPath: string | null,
	paperPath: string | null,
): {
	sidecar: CiteSidecar | null;
	loading: boolean;
	setSidecar: (sidecar: CiteSidecar | null) => void;
} {
	const [sidecar, setSidecar] = useState<CiteSidecar | null>(null);
	const [loading, setLoading] = useState(false);
	const reloadRef = useRef<(() => void) | null>(null);

	// Reload when this paper's ParseRefs backfill settles (event-driven,
	// replacing the old blocking list→parse fallback).
	useEffect(() => {
		if (!vaultPath || !paperPath) return;
		return subscribeLiveJobs((job) => {
			if (!matchesVault(vaultPath, job.vaultId, job.vaultPath)) return;
			if (job.kind !== "parseRefs") return;
			if (normPaperPath(job.paperPath) !== normPaperPath(paperPath)) return;
			if (
				job.state === "succeeded" ||
				job.state === "failed" ||
				job.state === "cancelled" ||
				job.state === "skipped"
			) {
				reloadRef.current?.();
			}
		});
	}, [vaultPath, paperPath]);

	// Sync direct re-parse updates across the References panel and PDF hover cards.
	useEffect(() => {
		if (!vaultPath || !paperPath) return;
		const target = normPaperPath(paperPath);
		const listener: SidecarListener = (v, p, next) => {
			if (
				matchesVault(vaultPath, undefined, v) &&
				normPaperPath(p) === target
			) {
				setSidecar(next);
			}
		};
		sidecarListeners.add(listener);
		return () => {
			sidecarListeners.delete(listener);
		};
	}, [vaultPath, paperPath]);

	useEffect(() => {
		setSidecar(null);
		if (!vaultPath || !paperPath) {
			reloadRef.current = null;
			return;
		}
		let cancelled = false;
		setLoading(true);
		const reload = () => {
			loadPaperRefsReadOnly(vaultPath, paperPath)
				.then((s) => {
					if (!cancelled) setSidecar(s);
				})
				.catch(() => {
					if (!cancelled) setSidecar(null);
				})
				.finally(() => {
					if (!cancelled) setLoading(false);
				});
		};
		reload();
		reloadRef.current = reload;
		return () => {
			cancelled = true;
			reloadRef.current = null;
		};
	}, [vaultPath, paperPath]);

	return { sidecar, loading, setSidecar };
}
