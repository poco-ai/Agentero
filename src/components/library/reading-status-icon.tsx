/**
 * GitHub-issue-style reading mark: an outer ring, plus an inner circular
 * progress ring only after the paper has actual reading progress.
 */
import type { ReadingState } from "@/lib/paper/reading-progress";

const OUTER_R = 6.4;
const INNER_R = 3.25;
const OUTER_STROKE = 1.5;
const INNER_STROKE = 1.65;
const INNER_C = 2 * Math.PI * INNER_R;

export function ReadingStatusIcon({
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
