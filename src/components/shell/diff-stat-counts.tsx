/**
 * Baseline-aligned `+N −M` diff stat counters shared across `SidebarDiffView`,
 * `SidebarChangesList`, and `TurnChangesCard`.
 *
 * Uses native `font-sans` with Unicode minus (`\u2212`, `−`) paired with `+`
 * (`U+002B`) on a single `items-baseline` row so both signs share identical
 * advance width, stroke weight, and horizontal bar height (matching SF Pro,
 * Geist, and Segoe UI), and all digits share the exact same text baseline.
 */

import { cn } from "@/lib/core/utils";
import { DIFF_STAT_CLASS, DIFF_TONES } from "@/lib/ui/diff-tokens";

export function DiffStatCounts({
	added,
	removed,
	hideZero = false,
	muted = false,
	selected = false,
	className,
}: {
	added: number;
	removed: number;
	/** Hide `+0` or `−0` when zero (used in compact list rows). */
	hideZero?: boolean;
	/** Neutral color (used for Recently Confirmed rows). */
	muted?: boolean;
	/** Inverted foreground on selected sidebar rows. */
	selected?: boolean;
	className?: string;
}) {
	const showAdded = !hideZero || added > 0;
	const showRemoved = !hideZero || removed > 0;
	if (!showAdded && !showRemoved) return null;

	const addClass = selected
		? "text-sidebar-primary-foreground/90"
		: muted
			? "text-muted-foreground"
			: DIFF_TONES.insert.stat;
	const removeClass = selected
		? "text-sidebar-primary-foreground/90"
		: muted
			? "text-muted-foreground"
			: DIFF_TONES.delete.stat;

	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-baseline gap-1.5 leading-none",
				DIFF_STAT_CLASS,
				className,
			)}
		>
			{showAdded ? <span className={addClass}>{`+${added}`}</span> : null}
			{showRemoved ? (
				<span className={removeClass}>{`\u2212${removed}`}</span>
			) : null}
		</span>
	);
}
