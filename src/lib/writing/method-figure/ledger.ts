import { z } from "zod";
import i18n from "@/i18n";

export const formats = {
	image: "png",
	pipeline: "svg",
	svg: "svg",
	mermaid: "mmd",
	tikz: "tex",
	matplotlib: "py",
	external: "txt",
} as const;
export type FigureFormat = keyof typeof formats;
export const localFormat = (format: FigureFormat) =>
	format === "pipeline" || format === "svg" || format === "mermaid";
export const sourceLimit = 120_000;
const score = z.number().min(0).max(10);
const reviewSchema = z.object({
	seen: z.boolean(),
	requiresFix: z.boolean().optional(),
	accuracy: score,
	legibility: score,
	style: score,
	checks: z.array(
		z.object({ id: z.number().int().positive(), met: z.boolean() }),
	),
	issues: z.array(z.string().trim().min(1).max(1000)).max(20),
});
export type Review = z.infer<typeof reviewSchema>;
const fraction = z.number().min(0).max(1);
const mark = z.object({
	id: z.uuid(),
	kind: z.enum(["box", "lasso"]),
	points: z
		.array(z.object({ x: fraction, y: fraction }))
		.min(2)
		.max(1024),
	note: z.string().max(2000),
});
export type Region = z.infer<typeof mark>;
// Unsent annotations are separate from the shared history of published turns.
export const draftSchema = z.object({
	request: z.string().max(5000),
	regions: z.array(mark).max(8),
	model: z.enum(["senseNova", "qwenEdit", "external"]),
});
export type FigureDraft = z.infer<typeof draftSchema>;
const versionSchema = z.object({
	brief: z.string().max(3000).optional(),
	model: z.enum(["senseNova", "moss", "qwenEdit", "external"]).optional(),
	regions: z.array(mark).max(8).optional(),
	id: z.uuid(),
	parent: z.uuid().nullable(),
	format: z.enum([
		"image",
		"pipeline",
		"svg",
		"mermaid",
		"tikz",
		"matplotlib",
		"external",
	]),
	source: z.string().min(1).max(sourceLimit),
	plan: z.string().max(sourceLimit).optional(),
	context: z.string(),
	// A manuscript-only revision the author checked against the existing PNG.
	verifiedContext: z.string().optional(),
	references: z.array(z.string()),
	requirements: z.array(z.number()),
	request: z.string(),
	review: reviewSchema.nullable(),
	forgotten: z.array(z.number()),
	missing: z.array(z.number()),
	lostLabels: z.array(z.string()).optional(),
	drift: z.boolean(),
});
export type FigureVersion = z.infer<typeof versionSchema>;
export const ledgerSchema = z.object({
	schema: z.literal(1),
	project: z.string(),
	caption: z.string().optional(),
	method: z.string().optional(),
	target: z.string().optional(),
	requirements: z.array(
		z.object({
			id: z.number().int().positive(),
			text: z.string().min(1),
			active: z.boolean(),
		}),
	),
	versions: z.array(versionSchema),
	best: z.uuid().nullable(),
	authorChoice: z.uuid().optional(),
	base: z.uuid().nullable(),
	references: z.array(z.string()).max(3).nullable(),
});
export type Ledger = z.infer<typeof ledgerSchema>;

export function versionDescription(version: FigureVersion) {
	if (!version.regions?.length) return version.request;
	const notes = version.regions.map((r) => r.note.trim()).filter(Boolean);
	return [...new Set([version.request, ...notes].filter(Boolean))].join(" · ");
}

export function withRequest(ledger: Ledger, request: string): Ledger {
	const requirements = [...ledger.requirements];
	for (const line of request.split(/\r?\n/)) {
		const text = line.trim();
		if (!text) continue;
		const prior = requirements.findIndex((rule) => rule.text === text);
		if (prior === -1)
			requirements.push({ id: requirements.length + 1, text, active: true });
		else requirements[prior] = { ...requirements[prior], active: true };
	}
	return { ...ledger, requirements };
}

export function responseBody(content: string) {
	const blocks = Array.from(
		content.matchAll(/^[ \t]*```[^\n]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/gm),
	);
	return (blocks.at(-1)?.[1] ?? content).trim();
}

/** Accept trailing commentary outside a single unambiguous JSON object and
 * line comments after delimiters, preserving quoted strings verbatim. */
export function responseJson(content: string) {
	const body = responseBody(content);
	const json = body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1);
	return JSON.parse(
		json.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*/g, (part) =>
			part.startsWith("//") ? "" : part,
		),
	);
}

function parseResponse<T>(schema: z.ZodType<T>, content: string): T {
	try {
		return schema.parse(responseJson(content));
	} catch {
		throw new Error(i18n.t("latexBuild:figure.invalidReply"));
	}
}

const changes = z.object({
	base: z.uuid(),
	edits: z
		.array(z.object({ find: z.string().min(1), replace: z.string() }))
		.min(1)
		.max(64),
});

/** Resolve against the immutable parent, then apply from right to left. */
export function applyFigurePatch(parent: FigureVersion, content: string) {
	const { base, edits } = parseResponse(changes, content);
	const source = parent.plan ?? parent.source;
	const invalid = () => new Error(i18n.t("latexBuild:figure.patchConflict"));
	if (base !== parent.id) throw invalid();
	const spans = edits
		.map(({ find, replace }) => {
			const from = source.indexOf(find);
			if (from < 0 || source.indexOf(find, from + 1) !== -1) throw invalid();
			return { from, to: from + find.length, replace };
		})
		.sort((a, b) => b.from - a.from);
	let next = source;
	let end = source.length;
	let removed = 0;
	for (const { from, to, replace } of spans) {
		if (to > end) throw invalid();
		removed += to - from;
		next = next.slice(0, from) + replace + next.slice(to);
		end = from;
	}
	if (
		removed > source.length * 0.7 ||
		next.length - source.length > Math.max(1200, source.length * 0.7) ||
		next === source ||
		next.length > sourceLimit ||
		!next.trim()
	)
		throw invalid();
	return next;
}

export function assessFigure(
	ledger: Ledger,
	content: string,
	visibleText?: string,
) {
	const review = parseResponse(reviewSchema, content);
	if (!review.seen) throw new Error(i18n.t("latexBuild:figure.noVision"));
	const met = new Map(review.checks.map((check) => [check.id, check.met]));
	const rules = ledger.requirements.filter((rule) => rule.active);
	if (
		met.size !== review.checks.length ||
		rules.length !== met.size ||
		rules.some((r) => !met.has(r.id))
	) {
		throw new Error(i18n.t("latexBuild:figure.incompleteReview"));
	}
	const best = ledger.versions.find((v) => v.id === ledger.best);
	const text = visibleText?.replace(/\s+/g, " ");
	const lostLabels = new Set<string>();
	const missed = rules.filter((rule) => {
		const labels = Array.from(rule.text.matchAll(/`([^`\n]+)`/g), (m) => m[1]);
		const absent = labels.filter(
			(value) =>
				text !== undefined && !text.includes(value.replace(/\s+/g, " ")),
		);
		for (const value of absent) lostLabels.add(value);
		return !met.get(rule.id) || absent.length > 0;
	});
	const forgotten = missed
		.filter((r) =>
			ledger.versions.some(
				(v) =>
					v.requirements.includes(r.id) &&
					(v.id === ledger.authorChoice ||
						(v.review?.seen &&
							!v.missing.includes(r.id) &&
							!v.forgotten.includes(r.id))),
			),
		)
		.map((r) => r.id);
	const missing = missed
		.filter((r) => !forgotten.includes(r.id))
		.map((r) => r.id);
	const prior = best?.review;
	const drift =
		!!prior &&
		(["accuracy", "legibility", "style"] as const).some(
			(key) => review[key] < prior[key],
		);
	return {
		review,
		forgotten,
		missing,
		drift,
		lostLabels: Array.from(lostLabels),
	};
}

export function passesReview(version: FigureVersion) {
	const { review, missing, forgotten, drift } = version;
	return (
		!!review?.seen &&
		review.accuracy >= 8 &&
		review.legibility >= 7 &&
		review.style >= 7 &&
		!(review.requiresFix ?? review.issues.length > 0) &&
		!missing.length &&
		!forgotten.length &&
		!drift
	);
}

export function recordVersion(ledger: Ledger, version: FigureVersion): Ledger {
	const passed = passesReview(version);
	return {
		...ledger,
		versions: [...ledger.versions, version],
		base: passed || !ledger.best ? version.id : (ledger.base ?? version.id),
		best: passed ? version.id : ledger.best,
	};
}
