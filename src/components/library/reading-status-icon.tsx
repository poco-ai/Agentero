/**
 * GitHub-issue-style reading mark: an outer ring, plus an inner circular
 * progress ring only after the paper has actual reading progress.
 */
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
import type { PaperLibraryRow } from "@/lib/paper";
import {
	type PaperReadingProgress,
	type ReadingState,
	readingFraction,
	readingState,
} from "@/lib/paper/reading-progress";

const OUTER_R = 6.4;
const INNER_R = 3.25;
const OUTER_STROKE = 1.5;
const INNER_STROKE = 1.65;
const INNER_C = 2 * Math.PI * INNER_R;

function ReadingStatusIcon({
	state,
	fraction,
}: {
	state: ReadingState;
	fraction: number;
}) {
	const clamped = Math.min(1, Math.max(0, state === "read" ? 1 : fraction));
	const showProgress = state !== "unread" && clamped > 0;
	const drawn = showProgress ? Math.max(clamped, 0.08) : 0;

	return (
		<svg viewBox="0 0 16 16" className="size-4" aria-hidden>
			<circle
				cx="8"
				cy="8"
				r={OUTER_R}
				fill="none"
				stroke="currentColor"
				strokeWidth={OUTER_STROKE}
			/>
			{showProgress ? (
				<>
					<circle
						cx="8"
						cy="8"
						r={INNER_R}
						fill="none"
						stroke="currentColor"
						strokeWidth={INNER_STROKE}
						opacity={0.28}
					/>
					<circle
						cx="8"
						cy="8"
						r={INNER_R}
						fill="none"
						stroke="currentColor"
						strokeWidth={INNER_STROKE}
						strokeLinecap="round"
						strokeDasharray={`${INNER_C * drawn} ${INNER_C}`}
						transform="rotate(-90 8 8)"
					/>
				</>
			) : null}
		</svg>
	);
}

export function ReadingStatus({
	paper,
	progress,
	mode,
	onToggleFinished,
}: {
	paper: PaperLibraryRow;
	progress?: PaperReadingProgress;
	mode: "card" | "text" | "icon";
	onToggleFinished?: (paper: PaperLibraryRow, finished: boolean) => void;
}) {
	const { t } = useTranslation("sidebar");
	const state = readingState(progress, paper.is_read);
	const fraction = readingFraction(progress, paper.is_read);
	const stateLabel = t(`papersLibrary.progressState.${state}`);
	const actionLabel = t(
		state === "read"
			? "papersLibrary.progressMarkUnread"
			: "papersLibrary.progressMarkRead",
	);
	const statusTone =
		state === "read"
			? "text-success-ink"
			: state === "reading"
				? "text-brand-ink"
				: "text-muted-foreground";
	const classes = cn(
		"inline-flex max-w-full min-w-0 items-center gap-1 align-middle",
		statusTone,
	);
	const content = (
		<>
			<span
				className={cn(
					"inline-flex shrink-0",
					mode === "card" && "[&>svg]:size-3.5",
				)}
			>
				<ReadingStatusIcon state={state} fraction={fraction} />
			</span>
			{mode !== "icon" && (
				<span
					className={cn(
						"shrink-0 font-medium",
						mode === "card" ? "text-caption" : "text-xs",
					)}
				>
					{stateLabel}
				</span>
			)}
		</>
	);
	if (!onToggleFinished)
		return (
			<span data-reading-status={state} className={classes} title={stateLabel}>
				{content}
			</span>
		);
	return (
		<button
			type="button"
			data-reading-status={state}
			className={cn(
				classes,
				"apple-press cursor-pointer rounded-full outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/45",
				mode === "card" && "-ml-1.5 px-1.5 py-0.5",
				mode === "text" && "-ml-1 px-1 py-0.5",
			)}
			aria-label={actionLabel}
			title={stateLabel}
			onClick={(event) => {
				event.stopPropagation();
				onToggleFinished(paper, state !== "read");
			}}
		>
			{content}
		</button>
	);
}
