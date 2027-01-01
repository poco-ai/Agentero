import { FolderOpen, Loader2, RefreshCw } from "lucide-react";
import { Fragment, useEffect, useEffectEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewRow } from "@/components/sidebar/openreview-row";
import { Button } from "@/components/ui/button";
import {
	commands,
	events,
	type OpenReviewAction,
	type OpenReviewForum,
	type OpenReviewResult,
} from "@/generated/bindings";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import { cn } from "@/lib/core/utils";
import type { PaperMetadata } from "@/lib/paper";
import {
	openReviewAverages,
	openReviewGroup,
	openReviewThreads,
} from "@/lib/paper/openreview";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { supportsSidebarBrowser } from "@/lib/web-view/sidebar-browser-url";
import { revealFilePath } from "@/lib/workspace/file-path-actions";

type ReviewState = { url: string; paperKey: string } & (
	| { status: "loading" }
	| {
			verificationAtStart: number;
			status:
				| "verification"
				| "accessRequired"
				| "notPublic"
				| "rateLimited"
				| "failed";
	  }
	| ({
			status: "ready";
			refreshing?: boolean;
			refreshError?: "failed" | "rateLimited";
	  } & OpenReviewResult)
);

function reviewFailure(error: unknown) {
	switch ((error as ApiError)?.code) {
		case "openreview_verification_required":
			return "verification";
		case "openreview_access_required":
			return "accessRequired";
		case "openreview_not_public":
			return "notPublic";
		case "openreview_rate_limited":
			return "rateLimited";
		default:
			return "failed";
	}
}

export function useOpenReview(
	url: string | null,
	vaultPath: string | null,
	meta: PaperMetadata | null,
) {
	// Two papers can share a forum, including across vaults. Never use a
	// logical paper ID as a filesystem path.
	const paperKey = `${vaultPath ?? ""}\0${meta?.path || meta?.id || ""}`;
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const [state, setState] = useState<ReviewState | null>(null);
	const [verification, setVerification] = useState(0);
	const current =
		state?.url === url && state.paperKey === paperKey ? state : null;

	// The browser can finish verification before an earlier request returns
	// its 403. Retry only a blocked request from before the new session.
	useTauriEvent(
		events.openreviewVerification,
		() => setVerification((v) => v + 1),
		{ scope: "window" },
	);
	const retry = useEffectEvent(() => void load("refresh"));
	useEffect(() => {
		if (
			(current?.status === "verification" ||
				current?.status === "accessRequired") &&
			current.verificationAtStart < verification
		)
			retry();
	}, [current, verification]);

	useEffect(() => {
		setState((previous) =>
			previous?.url === url && previous.paperKey === paperKey ? previous : null,
		);
	}, [url, paperKey]);

	const reportFailure = useEffectEvent((state: ReviewState | null) => {
		if (state?.status === "failed") notifyError(t("failed"));
		if (state?.status === "ready" && state.refreshError) {
			notifyError(
				t(state.refreshError === "failed" ? "refreshFailed" : "rateLimited"),
			);
		}
	});
	useEffect(() => {
		reportFailure(current);
	}, [current]);

	// Discard stale results even if the user reopens the very same paper.
	async function load(action: OpenReviewAction = "open") {
		if (!url || current?.status === "loading") return;
		const last = current?.status === "ready" ? current : null;
		if (last?.refreshing) return;
		const pending: ReviewState = last
			? { ...last, refreshing: true, refreshError: undefined }
			: { url, paperKey, status: "loading" };
		setState(pending);
		let result: ReviewState;
		try {
			const snapshot = await callCommand(() =>
				commands.paperOpenreviewReviews(
					url,
					action,
					vaultPath && meta?.path && !isRemoteVaultHandle(vaultPath)
						? { vaultPath, path: meta.path }
						: null,
				),
			);
			result = {
				url,
				paperKey,
				status: "ready",
				...snapshot,
			};
		} catch (error) {
			const status = reviewFailure(error);
			// Keep the current reviews after network errors, but never
			// keep using a snapshot after the server denies access.
			result =
				last && (status === "failed" || status === "rateLimited")
					? { ...last, refreshError: status }
					: { url, paperKey, status, verificationAtStart: verification };
		}
		setState((previous) => (previous === pending ? result : previous));
	}

	return { current, load, close: () => setState(null) };
}

const SCORE_FORMAT = new Intl.NumberFormat(undefined, {
	maximumFractionDigits: 2,
});

function ReviewList({ forum }: { forum: OpenReviewForum }) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const threads = openReviewThreads(forum.notes);
	const hasReview = threads.some(({ note }) => note.kind === "review");
	const averages = openReviewAverages(threads);
	const avgItems = (
		[
			["rating", "avgRating"],
			["confidence", "avgConfidence"],
		] as const
	).flatMap(([key, labelKey]) => {
		const value = averages[key];
		return value == null
			? []
			: [{ key, label: t(labelKey), value: SCORE_FORMAT.format(value) }];
	});
	return (
		<div className="@container/reviews content-arrive grid grid-cols-[minmax(0,1fr)_auto] gap-y-0.5">
			{avgItems.length > 0 && (
				<div
					className={cn(
						"col-span-full mx-2 mb-2 grid overflow-hidden rounded-lg border border-(--hairline) bg-foreground/[0.025]",
						avgItems.length === 2
							? "grid-cols-2 divide-x divide-border/50"
							: "grid-cols-1",
					)}
				>
					{avgItems.map(({ key, label, value }) => (
						<div key={key} className="flex flex-col gap-1 px-3 py-2">
							<span className="truncate text-caption leading-none text-muted-foreground">
								{label}
							</span>
							<span className="text-base leading-none font-semibold tracking-tight text-foreground tabular-nums">
								{value}
							</span>
						</div>
					))}
				</div>
			)}
			{!hasReview && (
				<p className="col-span-full px-2 py-2 text-xs text-muted-foreground">
					{t("empty")}
				</p>
			)}
			{threads.map((thread, index) => {
				const group = openReviewGroup(thread.note.kind);
				const prev = threads[index - 1];
				const showDivider =
					index === 0 ? !hasReview : openReviewGroup(prev.note.kind) !== group;
				return (
					<Fragment key={thread.note.id}>
						{showDivider && (
							<hr className="col-span-full mx-2 my-1.5 border-0 border-t border-(--hairline)" />
						)}
						<OpenReviewRow forum={forum} thread={thread} />
					</Fragment>
				);
			})}
		</div>
	);
}

function ReviewTimestamp({ forum, cached, cachePath }: OpenReviewResult) {
	const { t, i18n } = useTranslation("sidebar", {
		keyPrefix: "paperInfo.reviews",
	});
	const time = new Date(forum.fetchedAt).toLocaleString(i18n.language, {
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
	const label = (
		<time className="block truncate" dateTime={forum.fetchedAt} title={time}>
			{t(cached ? "cached" : "updated", { time })}
		</time>
	);
	return (
		<div className="min-w-0 flex-1 text-caption tabular-nums">
			{cachePath ? (
				<button
					type="button"
					className="openreview-action -ml-1 inline-flex h-6 max-w-full items-center gap-1 rounded-md px-1 transition-colors duration-(--motion-duration-micro) hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
					title={t("showCache")}
					aria-label={t("showCache")}
					onClick={() =>
						void revealFilePath(cachePath).catch(() =>
							notifyError(i18n.t("sidebar:fileTree.revealFailed")),
						)
					}
				>
					<FolderOpen className="size-3 shrink-0" aria-hidden />
					{label}
				</button>
			) : (
				label
			)}
		</div>
	);
}

export function OpenReviewPanel({
	state,
	load,
}: {
	state: ReviewState;
	load: (action: OpenReviewAction) => Promise<void>;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const { status } = state;
	const venue = status === "ready" ? state.forum.venue : null;
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{status === "ready" && (
				<div className="shrink-0 px-3 pb-2 text-muted-foreground">
					{venue && (
						<p
							title={venue}
							className="truncate pt-0.5 text-caption text-muted-foreground/85"
						>
							{venue}
						</p>
					)}
					<div className="flex items-center justify-between gap-1 pt-0.5">
						<ReviewTimestamp {...state} />
						<Button
							type="button"
							variant="ghost"
							className="openreview-action -mr-1 shrink-0"
							size="icon-xs"
							title={t("refresh")}
							aria-label={t("refresh")}
							disabled={state.refreshing}
							aria-busy={state.refreshing}
							onClick={() => void load("refresh")}
						>
							<RefreshCw
								className={
									state.refreshing
										? "animate-spin motion-reduce:animate-none"
										: undefined
								}
								aria-hidden
							/>
						</Button>
					</div>
				</div>
			)}
			<div
				data-review-scroll
				className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-2.5 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden"
			>
				{status === "ready" ? (
					<>
						{state.refreshError && (
							<p
								className="px-2 pb-2 text-xs text-muted-foreground"
								role="status"
							>
								{t(
									state.refreshError === "failed"
										? "refreshFailed"
										: "rateLimited",
								)}
							</p>
						)}
						<ReviewList forum={state.forum} />
					</>
				) : status === "loading" ? (
					<p
						role="status"
						className="flex items-center gap-2 px-2 py-2.5 text-xs text-muted-foreground"
					>
						<Loader2
							className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
							aria-hidden
						/>
						<span>{t("loading")}</span>
					</p>
				) : (
					<div className="content-arrive flex flex-col items-start gap-2.5 px-2 py-2.5 text-xs leading-relaxed text-muted-foreground">
						<p role="status">
							{status === "verification" && supportsSidebarBrowser()
								? t("verificationInSidebar")
								: t(status)}
						</p>
						<Button
							type="button"
							variant="outline"
							className="openreview-action"
							size="xs"
							onClick={() =>
								void load(status === "verification" ? "verify" : "refresh")
							}
						>
							<RefreshCw aria-hidden />
							{status === "verification" ? t("verify") : t("retry")}
						</Button>
					</div>
				)}
			</div>
		</div>
	);
}
