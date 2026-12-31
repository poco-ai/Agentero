import { ArrowLeft, Link2 } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewIcon } from "@/components/icons/paper-service-icons";
import { OpenReviewPicker } from "@/components/paper/openreview-picker";
import { PaperTitle } from "@/components/paper/paper-title";
import {
	OpenReviewPanel,
	type ReviewListener,
	useOpenReview,
} from "@/components/sidebar/openreview-panel";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import type { OpenReviewResult } from "@/generated/bindings";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import {
	paperForum,
	type ReviewCandidate,
	type ReviewHints,
	type ReviewSummary,
} from "@/lib/paper/openreview-discovery";
import { publishPaperReviews } from "@/lib/paper/openreview-index";
import type { PaperMetadata } from "@/lib/paper/types";
import type { ApiError } from "@/lib/platform/ipc";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { linkPaperToOpenReview } from "@/lib/workspace/papers/actions";

export type ReviewTarget = {
	hints: ReviewHints;
	paper?: PaperMetadata;
	url: string | null;
	candidates?: ReviewCandidate[];
	preview?: OpenReviewResult;
};

type Props = {
	target: ReviewTarget;
	vaultPath: string | null;
	onClose: () => void;
	onSummary?: (url: string, ...result: Parameters<ReviewListener>) => void;
	renderImport?: (candidate: ReviewCandidate) => ReactNode;
};

export function OpenReviewDialog({
	target,
	vaultPath,
	onClose,
	onSummary,
	renderImport,
}: Props) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const { hints, paper } = target;
	const [choice, setChoice] = useState<ReviewCandidate | null>(null);
	const url = target.url ?? choice?.url;
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<"paperChanged" | "linkError" | null>(null);
	const [verified, setVerified] = useState<ReviewSummary>();
	const close = () => {
		if (!saving) onClose();
	};
	useOverlayRegistration("openreview-discovery", true, close);

	async function confirm() {
		if (
			!paper ||
			!vaultPath ||
			!choice ||
			saving ||
			verified?.url !== choice.url
		)
			return;
		setSaving(true);
		setError(null);
		try {
			const updated = await linkPaperToOpenReview(vaultPath, paper, choice.url);
			if (!updated) return;
			publishPaperReviews(vaultPath, updated, { summary: verified });
			notifySuccess(t("linkedSuccess"));
			onClose();
		} catch (e) {
			const problem =
				(e as ApiError)?.code === "openreview_paper_changed"
					? "paperChanged"
					: "linkError";
			setError(problem);
			notifyError(t(problem));
		} finally {
			setSaving(false);
		}
	}

	const fromLibrary =
		paper && (choice || paperForum(paper) === url) ? paper : null;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) close();
			}}
		>
			<DialogContent
				className="flex! max-h-[86vh] min-h-0 flex-col gap-3 overflow-hidden sm:max-w-2xl"
				onClick={(event) => {
					// Let the existing viewer or chat receive focus after navigation.
					if (
						event.target instanceof Element &&
						(event.target.closest("[data-review-chat]") ||
							(event.defaultPrevented && event.target.closest("a[href]")))
					)
						close();
				}}
			>
				<DialogHeader className="shrink-0 pr-6">
					<DialogTitle className="flex items-center gap-2 text-sm">
						<OpenReviewIcon className="size-4" />
						{t(url ? "reviewDialog" : "find")}
					</DialogTitle>
					<DialogDescription
						className="line-clamp-2 text-left"
						title={hints.title}
					>
						<PaperTitle text={hints.title} title="" />
					</DialogDescription>
				</DialogHeader>
				{!target.url && (
					<div className={choice ? "hidden" : "flex min-h-0 flex-col"}>
						<OpenReviewPicker
							hints={hints}
							initial={target.candidates}
							onSelect={(item) => {
								setVerified(undefined);
								setChoice(item);
							}}
						/>
					</div>
				)}
				{url && (
					<div className="flex h-[56vh] min-h-0 flex-col">
						<ReviewPreview
							key={url}
							url={url}
							paper={fromLibrary}
							vaultPath={fromLibrary ? vaultPath : null}
							choice={choice}
							preview={target.preview}
							onResult={(summary, snapshot, problem) => {
								setVerified(summary);
								onSummary?.(url, summary, snapshot, problem);
							}}
						/>
					</div>
				)}
				{error && (
					<p role="alert" className="text-xs text-destructive">
						{t(error)}
					</p>
				)}
				{url && (choice || renderImport) && (
					<DialogFooter className="shrink-0 gap-2">
						{choice && (
							<Button
								type="button"
								size="sm"
								variant="outline"
								className="sm:mr-auto"
								disabled={saving}
								onClick={() => {
									setChoice(null);
									setError(null);
								}}
							>
								<ArrowLeft aria-hidden />
								{t("chooseOther")}
							</Button>
						)}
						{choice && paper && vaultPath && (
							<Button
								type="button"
								size="sm"
								disabled={saving || verified?.url !== choice.url}
								onClick={() => void confirm()}
							>
								<Link2 aria-hidden />
								{t(saving ? "linking" : "link")}
							</Button>
						)}
						{!paper &&
							verified?.url === url &&
							renderImport?.(
								choice ?? {
									url,
									title: hints.title,
									authors: hints.authors,
									venue: hints.publication ?? null,
								},
							)}
					</DialogFooter>
				)}
			</DialogContent>
		</Dialog>
	);
}

function ReviewPreview({
	url,
	vaultPath,
	paper,
	choice,
	preview,
	onResult,
}: {
	url: string;
	vaultPath: string | null;
	paper: PaperMetadata | null;
	choice: ReviewCandidate | null;
	preview?: OpenReviewResult;
	onResult: ReviewListener;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const { current, load } = useOpenReview(
		url,
		vaultPath,
		paper,
		preview,
		onResult,
	);
	const started = useRef(false);
	const start = useEffectEvent(() => {
		if (!current) void load();
	});
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		start();
	}, []);
	const forum = current?.status === "ready" ? current.forum : null;
	return (
		<>
			{choice && (
				<div className="mb-2 space-y-1 rounded-lg bg-muted/60 px-3 py-2 text-xs">
					<p className="font-medium text-muted-foreground">
						{t("sourceLabel")}
					</p>
					<p className="line-clamp-2 font-medium break-words">
						<PaperTitle text={forum?.title || choice.title} title="" />
					</p>
					<p className="line-clamp-2 text-muted-foreground">
						{[choice.authors.join(", "), forum?.venue || choice.venue]
							.filter(Boolean)
							.join(" · ")}
					</p>
				</div>
			)}
			{current && <OpenReviewPanel state={current} load={load} />}
		</>
	);
}
