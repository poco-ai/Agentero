import type {
	GraphNode,
	GraphPaperMetaHints,
	GraphPartitionAssignment,
	GraphPartitionColumnSpec,
	GraphPartitionMode,
} from "./types";

export const MAX_EXPLICIT_PARTITIONS = 6;
export const PARTITION_OTHER_ID = "__other__";
export const PARTITION_UNASSIGNED_ID = "__unassigned__";

/** Minimal structural shape for a selectable custom property (avoids importing paper stores). */
export interface PartitionCustomProperty {
	id: string;
	name: string;
	type: string;
	options: readonly {
		id: string;
		name: string;
		color?: string;
	}[];
}

export interface PartitionPaletteSwatch {
	solid: string;
	tint: string;
	border: string;
	text: string;
}

const LIGHT_SWATCHES: Record<string, PartitionPaletteSwatch> = {
	purple: {
		solid: "#7c3aed",
		tint: "rgba(124, 58, 237, 0.055)",
		border: "rgba(124, 58, 237, 0.24)",
		text: "#6d28d9",
	},
	orange: {
		solid: "#d97706",
		tint: "rgba(217, 119, 6, 0.055)",
		border: "rgba(217, 119, 6, 0.26)",
		text: "#b45309",
	},
	blue: {
		solid: "#2563eb",
		tint: "rgba(37, 99, 235, 0.055)",
		border: "rgba(37, 99, 235, 0.24)",
		text: "#1d4ed8",
	},
	red: {
		solid: "#db2777",
		tint: "rgba(219, 39, 119, 0.055)",
		border: "rgba(219, 39, 119, 0.24)",
		text: "#be185d",
	},
	green: {
		solid: "#059669",
		tint: "rgba(5, 150, 105, 0.055)",
		border: "rgba(5, 150, 105, 0.24)",
		text: "#047857",
	},
	teal: {
		solid: "#0891b2",
		tint: "rgba(8, 145, 178, 0.055)",
		border: "rgba(8, 145, 178, 0.24)",
		text: "#0e7490",
	},
	indigo: {
		solid: "#4f46e5",
		tint: "rgba(79, 70, 229, 0.055)",
		border: "rgba(79, 70, 229, 0.24)",
		text: "#4338ca",
	},
	yellow: {
		solid: "#ca8a04",
		tint: "rgba(202, 138, 4, 0.06)",
		border: "rgba(202, 138, 4, 0.28)",
		text: "#a16207",
	},
};

const DARK_SWATCHES: Record<string, PartitionPaletteSwatch> = {
	purple: {
		solid: "#a78bfa",
		tint: "rgba(167, 139, 250, 0.075)",
		border: "rgba(167, 139, 250, 0.28)",
		text: "#c4b5fd",
	},
	orange: {
		solid: "#f59e0b",
		tint: "rgba(245, 158, 11, 0.075)",
		border: "rgba(245, 158, 11, 0.28)",
		text: "#fcd34d",
	},
	blue: {
		solid: "#60a5fa",
		tint: "rgba(96, 165, 250, 0.075)",
		border: "rgba(96, 165, 250, 0.28)",
		text: "#93c5fd",
	},
	red: {
		solid: "#f472b6",
		tint: "rgba(244, 114, 182, 0.075)",
		border: "rgba(244, 114, 182, 0.28)",
		text: "#f9a8d4",
	},
	green: {
		solid: "#34d399",
		tint: "rgba(52, 211, 153, 0.075)",
		border: "rgba(52, 211, 153, 0.28)",
		text: "#6ee7b7",
	},
	teal: {
		solid: "#22d3ee",
		tint: "rgba(34, 211, 238, 0.075)",
		border: "rgba(34, 211, 238, 0.28)",
		text: "#67e8f9",
	},
	indigo: {
		solid: "#818cf8",
		tint: "rgba(129, 140, 248, 0.075)",
		border: "rgba(129, 140, 248, 0.28)",
		text: "#a5b4fc",
	},
	yellow: {
		solid: "#facc15",
		tint: "rgba(250, 204, 21, 0.075)",
		border: "rgba(250, 204, 21, 0.28)",
		text: "#fde047",
	},
};

const NEUTRAL_LIGHT: PartitionPaletteSwatch = {
	solid: "#64748b",
	tint: "rgba(100, 116, 139, 0.045)",
	border: "rgba(100, 116, 139, 0.22)",
	text: "#475569",
};

const NEUTRAL_DARK: PartitionPaletteSwatch = {
	solid: "#94a3b8",
	tint: "rgba(148, 163, 184, 0.06)",
	border: "rgba(148, 163, 184, 0.24)",
	text: "#cbd5e1",
};

const COLOR_ORDER = [
	"purple",
	"orange",
	"blue",
	"red",
	"green",
	"teal",
	"indigo",
	"yellow",
] as const;

export function resolvePartitionSwatch(
	colorKey: string | null | undefined,
	fallbackIndex: number,
	isDark: boolean,
	neutral = false,
): PartitionPaletteSwatch {
	if (neutral) return isDark ? NEUTRAL_DARK : NEUTRAL_LIGHT;
	const table = isDark ? DARK_SWATCHES : LIGHT_SWATCHES;
	const normalized = colorKey?.trim().toLowerCase();
	if (normalized && table[normalized]) {
		return table[normalized];
	}
	const fallbackKey =
		COLOR_ORDER[Math.abs(fallbackIndex) % COLOR_ORDER.length] ?? "blue";
	return table[fallbackKey] ?? (isDark ? NEUTRAL_DARK : NEUTRAL_LIGHT);
}

/**
 * Extract the top-level sub-folder name under `papers/` (or first path segment)
 * for folder-based timeline partitioning. Papers directly under `papers/` return `null`.
 */
export function extractPaperFolderPartition(rawPath: string): string | null {
	const clean = rawPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
	if (!clean) return null;
	const segments = clean.split("/").filter(Boolean);
	if (segments.length <= 1) return null;
	if (segments[0]?.toLowerCase() === "papers") {
		return segments.length >= 3 ? (segments[1] ?? null) : null;
	}
	return segments[0] ?? null;
}

function isHiddenOrSystemTag(raw: string): boolean {
	const lower = raw.trim().toLowerCase();
	return (
		!lower ||
		lower.startsWith("@") ||
		lower.startsWith("#easyscholar:") ||
		lower.startsWith("#submitted:") ||
		lower.startsWith("#venue:")
	);
}

function normalizeTagLabel(raw: string): string {
	return raw.trim().replace(/^#+/, "").trim();
}

export interface ResolvePartitionOptions {
	mode: GraphPartitionMode;
	nodeMeta?: ReadonlyMap<string, GraphPaperMetaHints>;
	customProperties?: readonly PartitionCustomProperty[];
	otherLabel: string;
	unassignedLabel: string;
	maxExplicit?: number;
}

/**
 * Resolve deterministic column assignments for paper & ghost nodes on the
 * Lineage timeline. Returns `null` when partitioning is disabled (`none`).
 */
export function resolvePartitionAssignment(
	nodes: readonly GraphNode[],
	options: ResolvePartitionOptions,
): GraphPartitionAssignment | null {
	const {
		mode,
		nodeMeta,
		customProperties,
		otherLabel,
		unassignedLabel,
		maxExplicit = MAX_EXPLICIT_PARTITIONS,
	} = options;
	if (mode.kind === "none") return null;

	const papers = nodes.filter((n) => n.kind === "paper");
	const ghosts = nodes.filter((n) => n.kind === "ghost");
	if (papers.length === 0 && ghosts.length === 0) return null;

	const nodeColumn = new Map<string, string>();
	const secondaryColumns = new Map<string, string[]>();
	let explicitSpecs: GraphPartitionColumnSpec[] = [];

	if (mode.kind === "property") {
		const prop = customProperties?.find((p) => p.id === mode.propertyId);
		if (!prop) return null;

		const optionById = new Map(prop.options.map((opt) => [opt.id, opt]));
		const counts = new Map<string, number>();

		for (const paper of papers) {
			const meta = nodeMeta?.get(paper.path);
			const optionId = meta?.customProps?.[prop.id]?.trim();
			if (optionId && optionById.has(optionId)) {
				counts.set(optionId, (counts.get(optionId) ?? 0) + 1);
			}
		}

		// Preserve user-defined option order from the custom property schema
		const populated = prop.options.filter(
			(opt) => (counts.get(opt.id) ?? 0) > 0,
		);
		const kept = populated.slice(0, maxExplicit);
		const keptIds = new Set(kept.map((opt) => opt.id));
		const hasOverflow = populated.length > maxExplicit;

		explicitSpecs = kept.map((opt, idx) => ({
			id: opt.id,
			label: opt.name,
			color: opt.color ?? COLOR_ORDER[idx % COLOR_ORDER.length],
		}));

		for (const paper of papers) {
			const optionId = nodeMeta
				?.get(paper.path)
				?.customProps?.[prop.id]?.trim();
			if (!optionId || !optionById.has(optionId)) {
				nodeColumn.set(paper.id, PARTITION_UNASSIGNED_ID);
			} else if (keptIds.has(optionId)) {
				nodeColumn.set(paper.id, optionId);
			} else if (hasOverflow) {
				nodeColumn.set(paper.id, PARTITION_OTHER_ID);
			}
		}
		if (hasOverflow) {
			explicitSpecs.push({
				id: PARTITION_OTHER_ID,
				label: otherLabel,
				color: null,
				isUnassigned: true,
			});
		}
	} else if (mode.kind === "folder") {
		const counts = new Map<string, number>();
		const paperFolder = new Map<string, string>();
		for (const paper of papers) {
			const folder = extractPaperFolderPartition(paper.path);
			if (!folder) continue;
			paperFolder.set(paper.id, folder);
			counts.set(folder, (counts.get(folder) ?? 0) + 1);
		}
		const ranked = [...counts.entries()].sort((a, b) =>
			b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0]),
		);
		const kept = ranked.slice(0, maxExplicit);
		const keptIds = new Set(kept.map(([id]) => id));
		const hasOverflow = ranked.length > maxExplicit;

		explicitSpecs = kept.map(([folder], idx) => ({
			id: folder,
			label: folder,
			color: COLOR_ORDER[idx % COLOR_ORDER.length],
		}));

		for (const paper of papers) {
			const folder = paperFolder.get(paper.id);
			if (!folder) {
				nodeColumn.set(paper.id, PARTITION_UNASSIGNED_ID);
			} else if (keptIds.has(folder)) {
				nodeColumn.set(paper.id, folder);
			} else if (hasOverflow) {
				nodeColumn.set(paper.id, PARTITION_OTHER_ID);
			}
		}
		if (hasOverflow) {
			explicitSpecs.push({
				id: PARTITION_OTHER_ID,
				label: otherLabel,
				color: null,
				isUnassigned: true,
			});
		}
	} else {
		// mode.kind === "tag"
		const tagCounts = new Map<string, number>();
		const tagMeta = new Map<string, { label: string; color?: string }>();
		const paperTags = new Map<string, string[]>();

		for (const paper of papers) {
			const metaTags = nodeMeta?.get(paper.path)?.tags;
			const sourceTags: readonly { name: string; color?: string | null }[] =
				metaTags?.length ? metaTags : paper.tags.map((name) => ({ name }));
			const seen = new Set<string>();
			const cleanList: string[] = [];
			for (const t of sourceTags) {
				if (isHiddenOrSystemTag(t.name)) continue;
				const label = normalizeTagLabel(t.name);
				if (!label) continue;
				const key = label.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				cleanList.push(key);
				tagCounts.set(key, (tagCounts.get(key) ?? 0) + 1);
				const prev = tagMeta.get(key);
				if (!prev) {
					tagMeta.set(key, { label, color: t.color ?? undefined });
				} else if (!prev.color && t.color) {
					prev.color = t.color;
				}
			}
			paperTags.set(paper.id, cleanList);
		}

		// Exclude universal tags (100% coverage) when distinguishing tags exist,
		// then rank by frequency and pick the highest-ranked matched tag per paper.
		const nonUniversal = [...tagCounts.entries()].filter(
			([, count]) => !(papers.length > 2 && count === papers.length),
		);
		const candidateEntries =
			nonUniversal.length > 0 ? nonUniversal : [...tagCounts.entries()];
		const ranked = candidateEntries.sort((a, b) =>
			b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0]),
		);

		const kept = ranked.slice(0, maxExplicit);
		const keptIds = new Set(kept.map(([id]) => id));
		const keptRank = new Map(kept.map(([id], idx) => [id, idx]));
		const hasOverflow = ranked.length > maxExplicit;

		explicitSpecs = kept.map(([key], idx) => {
			const info = tagMeta.get(key);
			return {
				id: key,
				label: info?.label ?? key,
				color: info?.color ?? COLOR_ORDER[idx % COLOR_ORDER.length],
			};
		});

		for (const paper of papers) {
			const keys = paperTags.get(paper.id) ?? [];
			const matchedKept = keys
				.filter((k) => keptIds.has(k))
				.sort((a, b) => (keptRank.get(a) ?? 99) - (keptRank.get(b) ?? 99));
			const primary = matchedKept[0];
			if (primary !== undefined) {
				nodeColumn.set(paper.id, primary);
				if (matchedKept.length > 1) {
					secondaryColumns.set(paper.id, matchedKept.slice(1));
				}
			} else if (keys.length > 0 && hasOverflow) {
				nodeColumn.set(paper.id, PARTITION_OTHER_ID);
			} else {
				nodeColumn.set(paper.id, PARTITION_UNASSIGNED_ID);
			}
		}
		if (hasOverflow) {
			explicitSpecs.push({
				id: PARTITION_OTHER_ID,
				label: otherLabel,
				color: null,
				isUnassigned: true,
			});
		}
	}

	// Assign unimported ghost nodes by majority vote of their linked library papers
	// (both citing sources for referenced ghosts and cited targets for citing ghosts).
	const explicitOrder = new Map(explicitSpecs.map((c, idx) => [c.id, idx]));
	for (const ghost of ghosts) {
		const votes = new Map<string, number>();
		const linkedPapers = [
			...(ghost.coCitedBy ?? []),
			...(ghost.citesLibrary ?? []),
		];
		for (const linkedId of linkedPapers) {
			const colId = nodeColumn.get(linkedId);
			if (!colId || colId === PARTITION_UNASSIGNED_ID) continue;
			if (!explicitOrder.has(colId)) continue;
			votes.set(colId, (votes.get(colId) ?? 0) + 1);
		}
		let bestId: string | null = null;
		let bestVotes = 0;
		for (const [colId, count] of votes) {
			if (count > bestVotes) {
				bestVotes = count;
				bestId = colId;
			} else if (
				count === bestVotes &&
				bestId !== null &&
				(explicitOrder.get(colId) ?? 99) < (explicitOrder.get(bestId) ?? 99)
			) {
				bestId = colId;
			}
		}
		nodeColumn.set(ghost.id, bestId ?? PARTITION_UNASSIGNED_ID);
	}

	const hasUnassigned = [...nodeColumn.values()].some(
		(colId) => colId === PARTITION_UNASSIGNED_ID,
	);
	const columns = [...explicitSpecs];
	if (hasUnassigned) {
		columns.push({
			id: PARTITION_UNASSIGNED_ID,
			label: unassignedLabel,
			color: null,
			isUnassigned: true,
		});
	}

	if (columns.length === 0) return null;

	return {
		columns,
		nodeColumn,
		secondaryColumns: secondaryColumns.size > 0 ? secondaryColumns : undefined,
	};
}
