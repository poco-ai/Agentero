import type { EasyScholarRankId } from "@/lib/settings/easy-scholar-ranks";
/**
 * System tag namespaces. These tags are written by the Host, not by the
 * renderer: the UI may display them but must not create, edit, or delete them.
 *
 * `#venue:` is retired. It is still recognized here so previously written
 * tags can be hidden immediately and cleaned up by the next Host sync.
 */

export const EASY_SCHOLAR_TAG_PREFIX = "#easyscholar:";
export const SUBMITTED_TAG_PREFIX = "#submitted:";
export const LEGACY_VENUE_TAG_PREFIX = "#venue:";

function hasPrefix(name: string, prefix: string): boolean {
	return name.trim().toLocaleLowerCase().startsWith(prefix);
}

export function isEasyScholarTagName(name: string): boolean {
	return hasPrefix(name, EASY_SCHOLAR_TAG_PREFIX);
}

export function isSubmittedTagName(name: string): boolean {
	return hasPrefix(name, SUBMITTED_TAG_PREFIX);
}

/** Retired authoritative-venue tag; never written again. */
export function isLegacyVenueTagName(name: string): boolean {
	return hasPrefix(name, LEGACY_VENUE_TAG_PREFIX);
}

/** Tags owned by the Host and unavailable to manual tag editing. */
export function isSystemManagedTagName(name: string): boolean {
	return isSubmittedTagName(name) || isEasyScholarTagName(name);
}

/** Host `rank=` labels → registry ids (labels are Host-owned, not i18n). */
const RANK_TAG_LABELS: Record<string, EasyScholarRankId> = {
	SCI: "sci",
	SSCI: "ssci",
	EI检索: "eii",
	CSSCI: "cssci",
	北大中文核心: "pku",
	CCF: "ccf",
	FMS: "fms",
	UTD24: "utd24",
	中科院升级版: "sciup",
	中科院小类: "sciupsmall",
	中科院TOP: "sciuptop",
	中科院基础版: "scibase",
	中科院预警: "sciwarn",
	"A&HCI": "ahci",
	ESCI: "esci",
	CSCD: "cscd",
	FT50: "ft50",
	AJG: "ajg",
	ABDC: "abdc",
};

/**
 * Registry id a stored metric tag belongs to, or null for legacy/unknown tags.
 * The Host writes `if=`, `if5=`, `jci=` and `rank=<label>[=<value>]`.
 */
export function easyScholarRankIdFromTagName(
	name: string,
): EasyScholarRankId | null {
	if (!isEasyScholarTagName(name)) return null;
	const rest = name.trim().slice(EASY_SCHOLAR_TAG_PREFIX.length);
	const eq = rest.indexOf("=");
	const key = (eq === -1 ? rest : rest.slice(0, eq)).trim().toLowerCase();
	const value = eq === -1 ? "" : rest.slice(eq + 1).trim();
	if (key === "if" || key === "if5" || key === "jci") return key;
	if (key !== "rank") return null;
	const label = value.split("=")[0]?.trim() ?? "";
	return RANK_TAG_LABELS[label.toLocaleUpperCase()] ?? null;
}
