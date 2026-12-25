/**
 * Selectable EasyScholar rank systems.
 *
 * The Host already writes every supported `#easyscholar:` tag at sync time, so
 * this registry only decides what the Library and Paper Info may display.
 * Filtering happens in the renderer: toggling a system costs no API call and
 * never rewrites paper metadata.
 *
 * Ids match the EasyScholar response field names (`sci`, `sciUp`, …) with the
 * numeric metrics (`if`, `if5`, `jci`) kept alongside them. Keep this list in
 * sync with `EASY_SCHOLAR_RANK_IDS` in the Host settings module and
 * `rank_label` in `easy_scholar.rs`.
 */
export const EASY_SCHOLAR_RANK_IDS = [
	"if",
	"if5",
	"jci",
	"sci",
	"ssci",
	"eii",
	"cssci",
	"pku",
	"ccf",
	"fms",
	"utd24",
	"sciup",
	"sciupsmall",
	"sciuptop",
	"scibase",
	"sciwarn",
	"ahci",
	"esci",
	"cscd",
	"ft50",
	"ajg",
	"abdc",
] as const;

export type EasyScholarRankId = (typeof EASY_SCHOLAR_RANK_IDS)[number];

/** Core systems enabled by default; additional systems stay off until chosen. */
export const DEFAULT_EASY_SCHOLAR_RANKS: readonly EasyScholarRankId[] = [
	"if",
	"if5",
	"jci",
	"sci",
	"ssci",
	"eii",
	"cssci",
	"pku",
	"ccf",
	"fms",
	"utd24",
];

export function isEasyScholarRankId(v: unknown): v is EasyScholarRankId {
	return (
		typeof v === "string" &&
		(EASY_SCHOLAR_RANK_IDS as readonly string[]).includes(v)
	);
}

/**
 * Keep only known ids and dedupe while preserving the configured order. An
 * empty array is meaningful ("hide all rank metrics") and therefore preserved.
 */
export function normalizeEasyScholarRanks(raw: unknown): EasyScholarRankId[] {
	if (!Array.isArray(raw)) return [];
	const out: EasyScholarRankId[] = [];
	const seen = new Set<EasyScholarRankId>();
	for (const entry of raw) {
		if (typeof entry !== "string") continue;
		const normalized = entry.trim().toLowerCase();
		if (!isEasyScholarRankId(normalized) || seen.has(normalized)) continue;
		seen.add(normalized);
		out.push(normalized);
	}
	return out;
}

/** True when `ranks` matches the default selection and order verbatim. */
export function isDefaultEasyScholarRanks(
	ranks: readonly EasyScholarRankId[],
): boolean {
	return (
		ranks.length === DEFAULT_EASY_SCHOLAR_RANKS.length &&
		ranks.every((id, index) => id === DEFAULT_EASY_SCHOLAR_RANKS[index])
	);
}

/** Toggle one rank system without disturbing the order of remaining items. */
export function toggleEasyScholarRank(
	ranks: readonly EasyScholarRankId[],
	id: EasyScholarRankId,
): EasyScholarRankId[] {
	if (ranks.includes(id)) {
		return ranks.filter((candidate) => candidate !== id);
	}
	return [...ranks, id];
}

/** Move `fromId` to the slot currently occupied by `toId`. */
export function reorderEasyScholarRanks(
	ranks: readonly EasyScholarRankId[],
	fromId: EasyScholarRankId,
	toId: EasyScholarRankId,
): EasyScholarRankId[] {
	if (fromId === toId) return [...ranks];
	const fromIdx = ranks.indexOf(fromId);
	const toIdx = ranks.indexOf(toId);
	if (fromIdx < 0 || toIdx < 0) return [...ranks];
	const next = [...ranks];
	const [moved] = next.splice(fromIdx, 1);
	next.splice(toIdx, 0, moved);
	return next;
}
