import { useEffect, useEffectEvent, useRef, useState } from "react";
import { commands, type OpenReviewResult } from "@/generated/bindings";
import i18n from "@/i18n";
import {
	type ReviewProblem,
	type ReviewSummary,
	summarizeForum,
} from "@/lib/paper/openreview-discovery";
import { publishPaperReviews } from "@/lib/paper/openreview-index";
import { reviewFailure } from "@/lib/paper/openreview-lookup";
import type { PaperMetadata } from "@/lib/paper/types";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { currentVaultSession } from "@/lib/vault/store";

export const REVIEW_PAGE_SIZE = 8;
type CheckError = { url: string; reason: ReviewProblem };

/** Only the most recent page stays available for an immediate preview.
 * Unowned discussions never create a directory in the library. */
export function useOpenReviewResults(
	urls: readonly string[],
	owners: ReadonlyMap<string, PaperMetadata>,
	active: boolean,
) {
	const [summaries, setSummaries] = useState(
		() => new Map<string, (ReviewSummary & { title?: string | null }) | null>(),
	);
	const previews = useRef(new Map<string, OpenReviewResult>());
	const [paused, setPaused] = useState(false);
	const [error, setError] = useState<CheckError | null>(null);
	const [pending, setPending] = useState<string | null>(null);
	function remember(
		url: string,
		summary?: ReviewSummary,
		result?: OpenReviewResult,
		problem?: ReviewProblem,
	) {
		previews.current.delete(url);
		if (result && !result.cachePath) {
			previews.current.set(url, result);
			const first = previews.current.keys().next().value;
			if (first && previews.current.size > REVIEW_PAGE_SIZE)
				previews.current.delete(first);
		}
		setSummaries((prev) => {
			const next = new Map(prev);
			if (summary) next.set(url, { ...summary, title: result?.forum.title });
			else if (problem === "notPublic") next.set(url, null);
			else next.delete(url);
			return next;
		});
		if (problem && problem !== "notPublic") {
			setError({ url, reason: problem });
			setPaused(true);
		} else {
			setError((prev) => (prev?.url === url ? null : prev));
		}
	}
	const checked = useEffectEvent((url: string) => summaries.has(url));
	const owner = useEffectEvent((url: string) => owners.get(url));
	const record = useEffectEvent(remember);
	useEffect(() => {
		if (!active || paused) return;
		const session = currentVaultSession();
		const vaultPath = session.vaultPath;
		let cancelled = false;
		const stale = () => cancelled || !session.isActive();
		async function check() {
			// Avoid starting duplicate work on a Strict Mode remount.
			await Promise.resolve();
			for (const url of urls) {
				if (stale()) return;
				if (checked(url)) continue;
				const paper = owner(url);
				const target =
					vaultPath && paper ? { vaultPath, path: paper.path } : null;
				setPending(url);
				try {
					const snapshot = await callCommand(() =>
						commands.paperOpenreviewReviews(url, "open", target),
					);
					if (stale()) return;
					const summary = summarizeForum(snapshot.forum);
					if (vaultPath && paper)
						publishPaperReviews(vaultPath, paper, {
							summary,
							persisted: !!snapshot.cachePath,
						});
					record(url, summary, snapshot);
				} catch (e) {
					if (stale()) return;
					const reason = reviewFailure(e);
					if (vaultPath && paper)
						publishPaperReviews(vaultPath, paper, { problem: reason });
					record(url, undefined, undefined, reason);
					if (reason === "notPublic") continue;
					if (reason === "failed")
						notifyError(i18n.t("sidebar:openReviewDiscovery.checkFailed"));
					break;
				}
			}
			if (!stale()) setPending(null);
		}
		void check();
		return () => {
			cancelled = true;
		};
	}, [urls, active, paused]);
	return {
		summaries,
		paused,
		error,
		pending: active && !paused ? pending : null,
		preview: (url: string) => previews.current.get(url),
		remember,
		pause: () => setPaused(true),
		resume: () => {
			setError(null);
			setPaused(false);
		},
	};
}
