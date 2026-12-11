/**
 * Shared diff visual tokens reused across Settings Diagnostics (`WikiLinkDiff`),
 * `SidebarDiffView`, `SidebarChangesList`, and `TurnChangesCard`.
 *
 * Uses palette red/emerald (not theme `destructive`) so removed hunks stay
 * clearly red across cream/light and dark surfaces, with two-tier contrast:
 * - Tier 1 (`block`): subtle whole-block/row background on changed content only
 * - Tier 2 (`inline`): stronger nested highlight on changed words/clauses
 */

export const DIFF_TONES = {
	delete: {
		/** Tier-1 subtle block background (applied to content block, never line-number gutter). */
		block: "bg-red-500/10 dark:bg-red-500/15",
		/** Tier-2 stronger nested inline highlight for changed words/clauses. */
		inline:
			"rounded-[2px] bg-red-500/25 px-0.5 font-medium text-red-900 dark:bg-red-500/35 dark:text-red-100",
		/** Focused edit pill (matches Doctor `GitLine` highlight). */
		doctorFocus:
			"shrink-0 rounded-sm bg-red-500/20 px-0.5 font-medium text-red-700 dark:bg-red-500/25 dark:text-red-300",
		sign: "text-red-600/80 dark:text-red-400/80",
		stat: "text-red-600 dark:text-red-400",
		badge: "bg-red-500/15 text-red-700 dark:text-red-400",
	},
	insert: {
		/** Tier-1 subtle block background (applied to content block, never line-number gutter). */
		block: "bg-emerald-500/10 dark:bg-emerald-500/15",
		/** Tier-2 stronger nested inline highlight for changed words/clauses. */
		inline:
			"rounded-[2px] bg-emerald-500/25 px-0.5 font-medium text-emerald-900 dark:bg-emerald-500/35 dark:text-emerald-100",
		/** Focused edit pill (matches Doctor `GitLine` highlight). */
		doctorFocus:
			"shrink-0 rounded-sm bg-emerald-500/25 px-0.5 font-medium text-emerald-800 dark:text-emerald-300",
		sign: "text-emerald-700/80 dark:text-emerald-400/80",
		stat: "text-emerald-600 dark:text-emerald-400",
		badge: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
	},
	modified: {
		stat: "text-amber-600 dark:text-amber-400",
		badge: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
	},
} as const;

/**
 * Shared typography for `+N -M` diff counters so `+` and `-` always render in
 * the same clean UI font with aligned tabular digits (never slashed monospace 0).
 */
export const DIFF_STAT_CLASS = "font-sans font-medium tabular-nums";
