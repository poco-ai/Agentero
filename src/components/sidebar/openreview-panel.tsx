import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { openReviewInSidebar } from "@/components/sidebar/openreview-link";
import { OpenReviewRow } from "@/components/sidebar/openreview-row";
import { Button } from "@/components/ui/button";
import { commands, type OpenReviewForum } from "@/generated/bindings";
import { openReviewThreads } from "@/lib/paper/openreview";
import { type ApiError, callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";

type ReviewState = { url: string; paperKey: string } & (
	| {
			status:
				| "loading"
				| "verification"
				| "accessRequired"
				| "rateLimited"
				| "failed";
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
	const current =
		state?.url === url && state.paperKey === paperKey ? state : null;

	useEffect(() => {
		setState((previous) =>
			previous?.url === url && previous.paperKey === paperKey ? previous : null,
		);
	}, [url, paperKey]);

	useEffect(() => {
		if (current?.status === "failed") notifyError(t("failed"));
	}, [current, t]);

	// Fetch only on a user action. Ignore a late result after a switch, close
	// or reopen, even if the user has already returned to the same paper.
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
			result = { url, paperKey, status: reviewFailure(error) };
		}
		setState((previous) => (previous === pending ? result : previous));
	}

	return { current, load, close: () => setState(null) };
}

function ReviewList({ forum }: { forum: OpenReviewForum }) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const threads = openReviewThreads(forum.notes);
	return (
		<div className="@container/reviews grid grid-cols-[minmax(0,1fr)_auto] divide-y pt-1">
			{!threads.some(({ note }) => note.kind === "review") && (
				<p className="col-span-full py-2 text-xs text-muted-foreground">
					{t("empty")}
				</p>
			)}
			{threads.map((thread) => (
				<OpenReviewRow key={thread.note.id} forum={forum} thread={thread} />
			))}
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
	const { status, url } = state;
	return (
		<div className="flex min-h-0 flex-1 flex-col px-3 pb-2">
			<div className="flex shrink-0 items-center gap-2 border-b pb-1.5 text-xs text-muted-foreground">
				<a
					href={url}
					onClick={openReviewInSidebar}
					target="_blank"
					rel="noreferrer"
					title={t("forum")}
					className="openreview-action inline-flex h-6 min-w-0 items-center gap-1 rounded-md px-1 transition-colors duration-(--motion-duration-micro) hover:underline focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
				>
					<span className="truncate">
						{(status === "ready" && state.forum.venue) || "OpenReview"}
					</span>
					<ExternalLink className="size-3 shrink-0" aria-hidden />
				</a>
				{status === "ready" && (
					<Button
						type="button"
						variant="ghost"
						className="openreview-action ml-auto"
						size="icon-xs"
						title={t("refresh")}
						aria-label={t("refresh")}
						onClick={() => void load()}
					>
						<RefreshCw aria-hidden />
					</Button>
				)}
			</div>
			<div
				data-review-scroll
				className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden"
			>
				{status === "ready" ? (
					<ReviewList forum={state.forum} />
				) : (
					<div className="flex flex-col items-start gap-2 py-2 text-xs text-muted-foreground">
						<p role="status">{t(status)}</p>
						{status !== "loading" && (
							<Button
								type="button"
								variant="outline"
								size="xs"
								onClick={() => void load(status === "verification")}
							>
								{status === "verification" ? t("verify") : t("retry")}
							</Button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
