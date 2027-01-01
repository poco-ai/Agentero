import { Loader2, RefreshCw } from "lucide-react";
import { Fragment, useEffect, useEffectEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewRow } from "@/components/sidebar/openreview-row";
import { Button } from "@/components/ui/button";
import { commands, events, type OpenReviewForum } from "@/generated/bindings";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import { cn } from "@/lib/core/utils";
import {
	openReviewAverages,
	openReviewGroup,
	openReviewThreads,
} from "@/lib/paper/openreview";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { supportsSidebarBrowser } from "@/lib/web-view/sidebar-browser-url";

type ReviewState = { url: string; paperKey: string } & (
	| { status: "loading" }
	| {
			verificationAtStart: number;
			status: "verification" | "accessRequired" | "rateLimited" | "failed";
	  }
	| { status: "ready"; forum: OpenReviewForum }
);

function reviewFailure(error: unknown) {
	switch ((error as ApiError)?.code) {
		case "openreview_verification_required":
			return "verification";
		case "openreview_access_required":
			return "accessRequired";
		case "openreview_rate_limited":
			return "rateLimited";
		default:
			return "failed";
	}
}

export function useOpenReview(url: string | null, paperKey: string) {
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
	const retry = useEffectEvent(() => void load());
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

	useEffect(() => {
		if (current?.status === "failed") notifyError(t("failed"));
	}, [current, t]);

	// Discard stale results even if the user reopens the very same paper.
	async function load(verify = false) {
		if (!url || current?.status === "loading") return;
		const pending: ReviewState = { url, paperKey, status: "loading" };
		setState(pending);
		let result: ReviewState;
		try {
			const forum = await callCommand(() =>
				commands.paperOpenreviewReviews(url, verify),
			);
			result = { url, paperKey, status: "ready", forum };
		} catch (error) {
			result = {
				url,
				paperKey,
				verificationAtStart: verification,
				status: reviewFailure(error),
			};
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

export function OpenReviewPanel({
	state,
	load,
}: {
	state: ReviewState;
	load: (verify?: boolean) => Promise<void>;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const { status } = state;
	const venue = status === "ready" ? state.forum.venue : null;
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{venue && (
				<p
					title={venue}
					className="shrink-0 truncate px-3 pt-0.5 pb-2 text-caption text-muted-foreground/85"
				>
					{venue}
				</p>
			)}
			<div
				data-review-scroll
				className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-2.5 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden"
			>
				{status === "ready" ? (
					<ReviewList forum={state.forum} />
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
							size="xs"
							onClick={() => void load(status === "verification")}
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
