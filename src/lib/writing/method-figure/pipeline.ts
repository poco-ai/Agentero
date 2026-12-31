import { z } from "zod";
import i18n from "@/i18n";
import { type FigureVersion, responseJson } from "./ledger";

// A compact intermediate format for the guided SVG preset. The model owns the
// graph. A small deterministic layout keeps geometry out of subsequent turns.
const label = z
	.string()
	.trim()
	.min(1)
	.max(130)
	.transform((s) => s.replace(/\s+/g, " "));
const icon = z.enum([
	"layers",
	"matrix",
	"tokens",
	"image",
	"checklist",
	"sum",
	"split",
	"update",
	"none",
]);
const node = z.object({
	id: z.string().regex(/^[a-zA-Z][\w-]{0,39}$/),
	label,
	note: label.optional(),
	icon: icon.optional().catch("none"),
	strips: z
		.array(z.object({ label, mask: z.string().regex(/^[01]{2,20}$/) }))
		.min(1)
		.max(5)
		.optional(),
});
const panel = z.object({
	title: label,
	color: z
		.string()
		.regex(/^#[a-fA-F0-9]{6}$/)
		.optional(),
	nodes: z.array(node).min(1).max(5),
});
const planSchema = z.object({
	panels: z.array(panel).min(2).max(5),
	edges: z.array(z.tuple([z.string(), z.string()])).max(30),
	bypass: z.preprocess(
		(value) =>
			Array.isArray(value) && value.length <= 1
				? value[0]
				: (value ?? undefined),
		z.tuple([z.string(), z.string(), label]).optional(),
	),
});

export const planInstructions = `Plan a print-ready diagram. The host handles layout and renders your JSON as an editable SVG. Output one fenced json block with this schema:
{"panels":[{"title":"short stage","color":"#27877D","nodes":[{"id":"a","label":"main label","note":"precise short detail","icon":"layers"}]},{"title":"next stage","nodes":[{"id":"b","label":"operation","icon":"matrix"}]}],"edges":[["a","b"]]}
Design 2–5 panels left to right with 1–5 nodes each, in top-to-bottom order. Prefer 3 panels, 2–3 nodes each. Use ASCII identifiers unique across panels. Use distinct muted 6-digit hex accents informed by reference figures. Use the manuscript's language and exact required labels. Use 2–4 words per label and 2–6 words per note. Never write full sentences. Use Unicode math (θ₀, Δ, −, →), no TeX or HTML. Include what makes this method novel. Use notes for exact equations or worked examples. Omit unsupported claims.
Optional icon: layers, matrix, tokens, image, checklist, sum, split, update or none. A node can instead include "strips":[{"label":"prefix","mask":"11110000"},{"label":"all","mask":"11111111"}] for 1–5 illustrative binary token strips in a SINGLE node; put all related strips on that same node for comparison. Use equal-length masks with 2–20 bits and concise strip labels.
Explicitly connect the entire graph. Each edge joins adjacent nodes within a panel (vertical) or nodes in neighboring panels (horizontal). No comments in JSON. No implied edges. Minimize crossings and avoid redundant arrows. To show a skip connection or feedback add one optional top-level "bypass":["source_id","destination_id","short label"] routed separately below the panels. Do not duplicate that pair in edges.`;

export const revisionInstructions = `Return only a JSON patch {"base":"parent UUID","edits":[...]} using as few edits as possible. Only include changed fields. Use stable node IDs and 1-based panel numbers. Allowed edits:
{"node":"id","label":"text","note":"detail","icon":"matrix"} or {"node":"id","strips":[{"label":"localized","mask":"11110000"}]} (use null to clear note or strips)
{"panel":1,"title":"Stage","color":"#27877D"} (only for adding, deleting or reordering nodes, supply the complete "nodes" list of that single panel)
{"edges":[["id1","id2"],["id2","id3"]]} replaces just the edge list.
{"bypass":["start","end","label"]} or {"bypass":null} for a dashed connection.
No repeated targets. Never change unaffected nodes. Never return a new diagram.`;

const revision = z.strictObject({
	base: z.uuid(),
	edits: z
		.array(
			z.union([
				z.strictObject({
					node: z.string(),
					label: label.optional(),
					note: label.nullish(),
					icon: icon.optional(),
					strips: node.shape.strips.nullable(),
				}),
				panel.partial().extend({ panel: z.number().int().positive() }).strict(),
				z.strictObject({ edges: planSchema.shape.edges }),
				z.strictObject({ bypass: planSchema.shape.bypass }),
			]),
		)
		.min(1)
		.max(32),
});

/** Address graph objects directly so whitespace, duplicate labels and equations
 * cannot change which node receives a correction. */
export function revisePipeline(
	parent: FigureVersion,
	content: string,
	allowUnchanged = false,
) {
	const invalid = () => new Error(i18n.t("latexBuild:figure.patchConflict"));
	try {
		const { base, edits } = revision.parse(responseJson(content));
		if (base !== parent.id || !parent.plan) throw invalid();
		const plan = planSchema.parse(JSON.parse(parent.plan));
		const before = JSON.stringify(plan);
		const nodes = plan.panels.flatMap((p) => p.nodes);
		const touched = new Set<string>();
		let replaced = 0;
		for (const edit of edits) {
			const key =
				"node" in edit
					? `node:${edit.node}`
					: "panel" in edit
						? `panel:${edit.panel}`
						: "edges" in edit
							? "edges"
							: "bypass";
			if (touched.has(key)) throw invalid();
			touched.add(key);
			if ("node" in edit) {
				const { node: id, ...fields } = edit;
				const target = nodes.find((n) => n.id === id);
				if (!target) throw invalid();
				Object.assign(target, fields);
				if (fields.note === null) delete target.note;
				if (fields.strips === null) delete target.strips;
			} else if ("panel" in edit) {
				const { panel: index, ...fields } = edit;
				const target = plan.panels[index - 1];
				if (!target || (fields.nodes && ++replaced > 1)) throw invalid();
				Object.assign(target, fields);
			} else Object.assign(plan, edit);
		}
		const after = JSON.stringify(planSchema.parse(plan));
		if (
			(!allowUnchanged && after === before) ||
			nodes.filter((n) => touched.has(`node:${n.id}`)).length >
				Math.max(2, nodes.length * 0.7)
		)
			throw invalid();
		return after;
	} catch {
		throw invalid();
	}
}

/** The author can change text without giving a model control of the graph. */
export function pipelineLabels(source: string, replacements?: string[]) {
	const plan = planSchema.parse(JSON.parse(source));
	const labels: { id: string; value: string }[] = [];
	const changes: string[] = [];
	const field = (original: string, id: string) => {
		const next = replacements?.[labels.length]?.trim() || original;
		labels.push({ id, value: original });
		if (next !== original) changes.push(`${original} → ${next}`);
		return next;
	};
	for (const p of plan.panels) {
		p.title = field(p.title, `stage-${p.nodes[0].id}`);
		for (const n of p.nodes) {
			n.label = field(n.label, `label-${n.id}`);
			if (n.note) n.note = field(n.note, `note-${n.id}`);
			for (const strip of n.strips ?? [])
				strip.label = field(strip.label, `strip-${n.id}-${labels.length}`);
		}
	}
	if (plan.bypass) plan.bypass[2] = field(plan.bypass[2], "bypass");
	return { labels, source: JSON.stringify(plan), changes };
}

const escapeXml = (s: string) =>
	s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const palette = ["#24746C", "#395BA5", "#98602B", "#80508F", "#9D4957"];

function glyph(name: z.infer<typeof icon>) {
	switch (name) {
		case "layers":
			return '<path d="M2 14 25 3 48 14 25 25Z" fill="currentColor" fill-opacity=".16"/><path d="m2 23 23 11 23-11 M2 32l23 11 23-11"/>';
		case "matrix":
			return Array.from(
				{ length: 16 },
				(_, i) =>
					`<rect x="${(i % 4) * 12 + 2}" y="${Math.floor(i / 4) * 12 + 2}" width="9" height="9" rx="1" stroke="none" fill="currentColor" opacity="${i % 4 < 2 ? ".95" : ".22"}"/>`,
			).join("");
		case "image":
			return '<rect x="2" y="6" width="46" height="37" rx="4"/><circle cx="34" cy="17" r="4"/><path d="M3 37 17 21l11 13 7-7 12 12" fill="currentColor" fill-opacity=".14"/>';
		case "tokens":
			return [0, 1, 2]
				.map(
					(i) =>
						`<rect x="${2 + 16 * i}" y="12" width="12" height="25" rx="3" fill="currentColor" fill-opacity="${i === 2 ? ".08" : ".34"}"/>`,
				)
				.join("");
		case "sum":
			return '<circle cx="25" cy="25" r="21"/><path d="M14 25h22 M25 14v22"/>';
		case "split":
			return '<path d="M2 25H12Q20 25 20 17T28 9H46L40 3 M46 9l-6 6 M12 25Q20 25 20 33T28 41H46l-6-6 M46 41l-6 6"/>';
		case "checklist":
			return [0, 1, 2]
				.map(
					(i) => `<path d="M3 ${10 + 15 * i}l4 4 8-9 M22 ${10 + 15 * i}h24"/>`,
				)
				.join("");
		case "update":
			return '<path d="M44 20A20 20 0 0 0 7 15l-1-10 M7 15l10-2 M6 30a20 20 0 0 0 37 5l1 10 M43 35l-10 2"/><path d="m18 25 5 5 10-11"/>';
		default:
			return "";
	}
}

export function pipelineSvg(raw: string) {
	const invalid = () => new Error(i18n.t("latexBuild:figure.invalidPlan"));
	let plan: z.infer<typeof planSchema>;
	try {
		plan = planSchema.parse(responseJson(raw));
	} catch {
		throw invalid();
	}
	const { panels, edges, bypass } = plan;
	// Strip labels replace the note and icon in this layout. Keep the review
	// transcript consistent with what was actually drawn.
	for (const p of panels)
		for (const n of p.nodes)
			if (n.strips) {
				delete n.note;
				delete n.icon;
			}
	const canvas = document.createElement("canvas").getContext("2d");
	if (!canvas) throw invalid();
	const ctx = canvas;
	const family = "Arial, Helvetica, sans-serif";
	const width = 364,
		gap = 64,
		pad = 24;
	function lines(input: string, size: number, weight: number, space: number) {
		ctx.font = `${weight} ${size}px ${family}`;
		const lines: string[] = [];
		input = input
			.replace(/_\{\\mathrm\{([a-zA-Z0-9]+)\}\}/g, "_$1")
			.replace(/\\theta\b/g, "θ")
			.replace(/\\Delta\b/g, "Δ");
		let current = "";
		for (const word of input.match(/\S+\s*/gu) ?? []) {
			if (current && ctx.measureText((current + word).trim()).width > space) {
				lines.push(current.trim());
				current = "";
			}
			current += word;
		}
		if (current) lines.push(current.trim());
		return lines;
	}
	const rows = (n: z.infer<typeof node>) => {
		const room = n.icon && n.icon !== "none" ? 233 : 300;
		return {
			head: lines(n.label, 19, 700, room),
			body: lines(n.note ?? "", 17, 400, room),
		};
	};
	const height = (n: z.infer<typeof node>) => {
		if (n.strips) return 68 + n.strips.length * 30;
		const { head, body } = rows(n);
		return Math.max(98, 46 + head.length * 25 + body.length * 22);
	};
	const span = (p: z.infer<typeof panel>) =>
		p.nodes.reduce((h, n) => h + height(n), 0) + (p.nodes.length - 1) * 38;
	const inner = Math.max(...panels.map(span));
	const total = panels.length * (width + gap) - gap + 2 * pad;
	const bottom = inner + 106;
	const ink = "#152536",
		line = "#45596D";
	const groups: string[] = [];
	const positions = new Map<
		string,
		{ x: number; y: number; index: number; row: number; h: number }
	>();
	function text(
		x: number,
		y: number,
		content: string,
		size: number,
		weight: number,
		color: string,
		space: number,
	) {
		ctx.font = `${weight} ${size}px ${family}`;
		const measured = ctx.measureText(content).width;
		const fitted = Math.min(
			size,
			Math.floor((size * space) / Math.max(1, measured)),
		);
		if (fitted < 12) throw invalid();
		return `<text x="${x}" y="${y}" font-size="${fitted}" font-weight="${weight}" fill="${color}">${escapeXml(content).replace(/_\{?([a-zA-Z0-9]+)\}?/g, '<tspan baseline-shift="sub" font-size="76%">$1</tspan>')}</text>`;
	}
	panels.forEach((p, index) => {
		const x = pad + index * (width + gap);
		const tone = p.color ?? palette[index];
		const rgb =
			tone
				.slice(1)
				.match(/../g)
				?.map((c) => Number.parseInt(c, 16)) ?? [];
		const scale = Math.min(
			1,
			127 / (0.21 * rgb[0] + 0.72 * rgb[1] + 0.07 * rgb[2]),
		);
		const accent =
			"#" +
			rgb
				.map((c) =>
					Math.floor(scale * c)
						.toString(16)
						.padStart(2, "0"),
				)
				.join("");
		const space = (inner - span(p)) / Math.max(1, p.nodes.length - 1);
		let y = 88 + (p.nodes.length === 1 ? Math.floor(space / 2) : 0);
		groups.push(`<g id="stage-${index + 1}" color="${accent}">
<rect x="${x}" y="12" width="${width}" height="${bottom - 12}" rx="14" fill="${accent}" fill-opacity=".055" stroke="${accent}" stroke-opacity=".32" stroke-width="1.5"/>
<rect x="${x + 14}" y="27" width="40" height="36" rx="9" fill="${accent}"/>
${text(x + 22, 52, String(index + 1).padStart(2, "0"), 21, 700, "#fff", 25)}
${text(x + 66, 53, p.title, 25, 700, ink, width - 78)}`);
		p.nodes.forEach((n, row) => {
			if (positions.has(n.id)) throw invalid();
			const h = height(n);
			positions.set(n.id, { x, y, h, index, row });
			const icon = n.strips ? "" : glyph(n.icon ?? "none");
			const tx = x + (icon ? 102 : 34);
			const { head, body } = rows(n);
			const top = y + (h - head.length * 25 - body.length * 22) / 2 + 17;
			groups.push(`<g id="node-${n.id}">
<rect x="${x + 16}" y="${y}" width="${width - 32}" height="${h}" rx="10" stroke="${accent}" stroke-width="1.6" stroke-opacity=".55" fill="white"/>
${icon ? `<g transform="translate(${x + 34} ${y + h / 2 - 25})" stroke="${accent}" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.75" fill="none">${icon}</g>` : ""}
${n.strips ? text(tx, y + 32, n.label, 22, 700, ink, 300) : head.map((value, i) => text(tx, top + i * 25, value, 22, 700, ink, x + width - tx - 29)).join("\n")}
${n.strips ? "" : body.map((value, i) => text(tx, top + head.length * 25 + 3 + i * 22, value, 18, 400, line, x + width - tx - 29)).join("\n")}`);
			n.strips?.forEach(({ label, mask }, i) => {
				const top = y + 51 + i * 30;
				const step = 173 / mask.length;
				groups.push(text(x + 34, top + 16, label, 17, 600, line, 116));
				for (const [j, bit] of Array.from(mask).entries())
					groups.push(
						`<rect x="${x + 159 + j * step}" y="${top}" width="${step - 3}" height="19" rx="3" fill="${bit === "1" ? accent : "#fff"}" stroke="${accent}" stroke-width="1.1" stroke-opacity=".6"/>`,
					);
			});
			groups.push("</g>");
			y += h + 38 + space;
		});
		groups.push("</g>");
	});
	const arrow = (d: string, dashed = false) =>
		`<path d="${d}" stroke="${line}" fill="none" stroke-width="2.7" ${dashed ? 'stroke-dasharray="7 5"' : ""} marker-end="url(#edge)"/>`;
	const connected = new Set<string>();
	for (const [from, to] of edges) {
		if (bypass?.[0] === from && bypass[1] === to) continue;
		const a = positions.get(from),
			b = positions.get(to);
		if (!a || !b || a === b) throw invalid();
		connected.add(from);
		connected.add(to);
		if (a.index === b.index) {
			if (Math.abs(a.row - b.row) !== 1) {
				groups.push(
					arrow(
						`M${a.x + width - 16} ${a.y + a.h / 2} H${a.x + width + 4} V${b.y + b.h / 2} H${b.x + width - 12}`,
					),
				);
				continue;
			}
			const down = a.y < b.y;
			groups.push(
				arrow(
					`M${a.x + width / 2} ${down ? a.y + a.h : a.y} V${down ? b.y - 4 : b.y + b.h + 4}`,
				),
			);
		} else {
			if (Math.abs(a.index - b.index) !== 1) {
				const right = a.x < b.x;
				groups.push(
					arrow(
						`M${a.x + (right ? width - 16 : 16)} ${a.y + a.h / 2} H${a.x + (right ? width + 8 : -8)} V${bottom + 8} H${b.x + (right ? -8 : width + 8)} V${b.y + b.h / 2} H${b.x + (right ? 12 : width - 12)}`,
					),
				);
				continue;
			}
			const right = a.x < b.x;
			const sy = a.y + a.h / 2,
				ey = b.y + b.h / 2;
			const sx = a.x + (right ? width - 16 : 16),
				ex = b.x + (right ? 12 : width - 12);
			const mid = (sx + ex) / 2;
			groups.push(
				arrow(
					`M${sx} ${sy} C${mid + (right ? 14 : -14)} ${sy} ${mid - (right ? 14 : -14)} ${ey} ${ex} ${ey}`,
				),
			);
		}
	}
	if (bypass) {
		const [from, to, label] = bypass;
		const a = positions.get(from),
			b = positions.get(to);
		if (!a || !b || a === b) throw invalid();
		connected.add(from);
		connected.add(to);
		const left = a.x <= b.x;
		const x1 = a.x + (left ? -12 : width + 12),
			x2 = b.x + (left ? width + 12 : -12);
		const y = bottom + 28;
		groups.push(
			arrow(
				`M${a.x + (left ? 16 : width - 16)} ${a.y + a.h * 0.7} H${x1} V${y} H${x2} V${b.y + b.h * 0.7} H${b.x + (left ? width - 12 : 12)}`,
				true,
			),
		);
		const w = Math.min(Math.abs(x1 - x2) - 40, 30 + label.length * 13),
			x = (x1 + x2 - w) / 2;
		groups.push(
			`<rect x="${x}" y="${y - 17}" width="${w}" height="35" fill="white"/>`,
			text(x + 12, y + 7, label, 19, 600, ink, w - 24),
		);
	}
	if (connected.size !== positions.size) throw invalid();
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${bottom + (bypass ? 58 : 14)}" font-family="${family}">
<defs><marker id="edge" markerUnits="userSpaceOnUse" markerWidth="14" markerHeight="14" refX="12" refY="7" orient="auto"><path d="M0,1 L12,7 L0,13Z" fill="${line}"/></marker></defs>
<rect width="100%" height="100%" fill="white"/>
${groups.join("\n")}
</svg>`;
	return { svg, plan: JSON.stringify(plan, null, 2) };
}
