import { useEffect, useRef, useState } from "react";
import { subscribeLiveJobs } from "@/lib/core/job-store";
import { matchesVault } from "@/lib/core/path";
import { type CiteSidecar, loadPaperRefsReadOnly } from "@/lib/paper/refs";

const normPaperPath = (p: string | null | undefined) =>
	(p ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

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
