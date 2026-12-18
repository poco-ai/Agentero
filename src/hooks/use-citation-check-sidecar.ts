import { useEffect, useRef, useState } from "react";
import type { JobSnapshot } from "@/generated/bindings";
import { matchesVault } from "@/lib/core/path";
import { subscribeJobs } from "@/lib/jobs/job-store";
import { invalidateCitationCheckCache } from "@/lib/paper/citation-extras";
import { type CitationCheckSidecar, citationCheckList } from "@/lib/paper/refs";

const normPaperPath = (p: string | null | undefined) =>
	(p ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

/**
 * Read-only citation-check sidecar for a paper, reloaded when its
 * CitationCheck **or ClaimCheck** job settles. The References panel runs
 * both checks; the hover cards read the same result. Uses the replaying
 * job subscription so a remount mid-run still shows the running state.
 */
export function useCitationCheckSidecar(
	vaultPath: string | null,
	paperPath: string | null,
): {
	check: CitationCheckSidecar | null;
	loading: boolean;
	/** True while the tier-1 check job is running. */
	running: boolean;
	/** True while the tier-2 claim check job is running. */
	claimRunning: boolean;
	/** The running tier-1 job (progress, phase, id to cancel); null when idle. */
	checkJob: JobSnapshot | null;
	/** The running tier-2 job; null when idle. */
	claimJob: JobSnapshot | null;
} {
	const [check, setCheck] = useState<CitationCheckSidecar | null>(null);
	const [loading, setLoading] = useState(false);
	const [checkJob, setCheckJob] = useState<JobSnapshot | null>(null);
	const [claimJob, setClaimJob] = useState<JobSnapshot | null>(null);
	const reloadRef = useRef<(() => void) | null>(null);

	// Track the jobs across remounts: snapshot deliveries replay active
	// work, live deliveries carry the actual settle transition.
	useEffect(() => {
		if (!vaultPath || !paperPath) return;
		return subscribeJobs((job) => {
			if (!matchesVault(vaultPath, job.vaultId, job.vaultPath)) return;
			if (job.kind !== "citationCheck" && job.kind !== "claimCheck") return;
			if (normPaperPath(job.paperPath) !== normPaperPath(paperPath)) return;
			const isClaim = job.kind === "claimCheck";
			const busy = job.state === "queued" || job.state === "running";
			if (isClaim) {
				setClaimJob(busy ? job : null);
			} else {
				setCheckJob(busy ? job : null);
			}
			if (busy) return;
			if (
				job.state === "succeeded" ||
				job.state === "failed" ||
				job.state === "cancelled" ||
				job.state === "skipped"
			) {
				// A fresh sidecar landed: hover-card session caches must re-read.
				invalidateCitationCheckCache();
				reloadRef.current?.();
			}
		});
	}, [vaultPath, paperPath]);

	useEffect(() => {
		setCheck(null);
		setCheckJob(null);
		setClaimJob(null);
		if (!vaultPath || !paperPath) {
			reloadRef.current = null;
			return;
		}
		let cancelled = false;
		setLoading(true);
		const reload = () => {
			citationCheckList(vaultPath, paperPath)
				.then((s) => {
					if (!cancelled) setCheck(s);
				})
				.catch(() => {
					if (!cancelled) setCheck(null);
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

	return {
		check,
		loading,
		running: checkJob != null,
		claimRunning: claimJob != null,
		checkJob,
		claimJob,
	};
}
