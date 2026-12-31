import i18n from "@/i18n";
import { basenameOf, dirnameOf, matchesVault } from "@/lib/core/path";
import { escapeLatex } from "@/lib/tex/html-to-latex";
import {
	buildTexProjectIndex,
	loadTexProjectIndex,
	readTexBuffers,
	type TexProjectIndex,
	texPathKey,
} from "@/lib/tex/project-index";
import { texSourceCode } from "@/lib/tex/source";
import { joinVaultPath } from "@/lib/vault/path";
import { contentHash } from "@/lib/writing/history";

const figureEnv = /\\begin\s*\{(figure\*?)\}[\s\S]*?\\end\s*\{\1\}/g;
const methodHeading =
	/\b(methods?|methodology|approach|architecture|proposed model|framework)\b|方法|模型架构|框架/i;
export const overview =
	/\b(overview|architecture|pipelines?|framework|workflow|schematic|overview of|method)\b|总览|框架|流程|架构/i;
export type FigureTarget = {
	key: string;
	path: string;
	line: number;
	caption: string;
	label?: string;
	graphic?: { from: number; to: number; path: string };
};

export type Manuscript = ReturnType<typeof readManuscript>;
export type FigureContext = { method: string; caption: string };
export function contextKey({ method, caption }: FigureContext) {
	return contentHash(JSON.stringify([method, caption]));
}

function findFigures(index: TexProjectIndex) {
	const targets: FigureTarget[] = [];
	for (const path of index.texFiles) {
		const key = texPathKey(path);
		const source = index.documents.get(key);
		if (!source?.includes("figure")) continue;
		const code = texSourceCode(source);
		for (const match of code.matchAll(figureEnv)) {
			const line = code.slice(0, match.index).split("\n").length;
			const outline = index.outline.find(
				(row) =>
					row.kind === "figure" &&
					row.line === line &&
					texPathKey(row.path ?? "") === key,
			);
			if (!outline) continue;
			const graphics = Array.from(
				match[0].matchAll(
					/\\includegraphics\*?\s*(?:\[[^\]]*\]\s*)?\{([^{}]+)\}/g,
				),
			);
			const label = /\\label\s*\{([^{}]+)\}/.exec(match[0])?.[1];
			const target: FigureTarget = {
				key: contentHash(
					JSON.stringify([
						key.slice(dirnameOf(index.rootPath).length),
						label ?? line,
					]),
				),
				label,
				line,
				path,
				caption: outline.rawTitle ?? outline.title,
			};
			if (graphics.length === 1) {
				const g = graphics[0];
				const from = match.index + g.index + g[0].lastIndexOf("{") + 1;
				target.graphic = { from, to: from + g[1].length, path: g[1] };
			}
			targets.push(target);
		}
	}
	return targets;
}

export function readManuscript(index: TexProjectIndex, active: string) {
	const section = index.outline.find(
		(row) => row.kind === "section" && methodHeading.test(row.title),
	);
	const path =
		section?.path ??
		index.texFiles.find((p) =>
			methodHeading.test(basenameOf(p).replace(/[_-]/g, " ")),
		) ??
		index.texFiles.find((p) => matchesVault(p, active)) ??
		index.rootPath;
	const line = section?.line ?? 1;
	const next = index.outline.find(
		(row) =>
			row.path === path &&
			row.kind === "section" &&
			row.line > line &&
			(row.level ?? 1) <= (section?.level ?? -1),
	);
	const source = index.documents.get(texPathKey(path)) ?? "";
	const body = texSourceCode(source)
		.split("\n")
		.slice(line - 1, next ? next.line - 1 : undefined)
		.join("\n");
	const seen = new Set([texPathKey(path)]);
	// Expand nested inputs only if they are already part of this TeX project.
	function expand(text: string, parent: string): string {
		return text
			.replace(figureEnv, "")
			.replace(
				/\\(?:input|include|subfile)\s*\{([^{}]+)\}/g,
				(cmd, arg: string) => {
					const file = /\.tex$/i.test(arg) ? arg : `${arg}.tex`;
					const key = [index.rootPath, parent]
						.map((p) => texPathKey(joinVaultPath(dirnameOf(p), file)))
						.find((p) => index.documents.has(p));
					if (!key || seen.has(key) || seen.size >= 32) return cmd;
					seen.add(key);
					return expand(texSourceCode(index.documents.get(key) ?? ""), key);
				},
			);
	}
	const method =
		expand(body, path)
			.split(/\\end\s*\{document\}/)[0]
			.split(/\\begin\s*\{document\}/)
			.at(-1)
			?.replace(/[ \t]+$/gm, "")
			.replace(/\n{3,}/g, "\n\n")
			.trim() ?? "";
	const targets = findFigures(index);
	const suggested =
		targets.find((t) =>
			t.graphic?.path.startsWith("figures/agentero-method-"),
		) ??
		targets.find(
			(t) =>
				t.graphic &&
				overview.test(`${t.label?.replace(/[-_]/g, " ") ?? ""} ${t.caption}`),
		);
	return { path, line, method, targets, suggested };
}

export async function loadManuscript(root: string, active: string) {
	const index = await loadTexProjectIndex(root);
	const documents = new Map(index.documents);
	for (const [path, content] of readTexBuffers()) {
		const key = texPathKey(path);
		if (documents.has(key)) documents.set(key, content);
	}
	const current = buildTexProjectIndex(index, documents);
	return { index: current, manuscript: readManuscript(current, active) };
}

export type TexChange = {
	path: string;
	source: string;
	from: number;
	to: number;
	insert: string;
};

/** Replace just the filename of a chosen single-image float. Preserve all TeX around it. */
export function figureTexChanges(
	index: TexProjectIndex,
	target: FigureTarget | undefined,
	caption: string,
	asset: string,
): TexChange[] {
	const root = index.rootPath;
	const source = index.documents.get(texPathKey(root)) ?? "";
	const code = texSourceCode(source);
	const changes: TexChange[] = [];
	const begin = code.search(/\\begin\s*\{document\}/);
	const invalid = () => new Error(i18n.t("latexBuild:figure.targetChanged"));
	if (begin < 0 || !/^figures\/agentero-method-[a-f0-9-]+\.png$/.test(asset))
		throw invalid();
	if (
		!/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{(?:[^{}]*,\s*)?graphicx\s*(?:,|\})/.test(
			code.slice(0, begin),
		)
	) {
		changes.push({
			path: root,
			source,
			from: begin,
			to: begin,
			insert: "\\usepackage{graphicx}\n",
		});
	}
	if (target) {
		const matches = findFigures(index).filter((row) => row.key === target.key);
		if (matches.length !== 1) throw invalid();
		const current = matches[0];
		const graphic = current?.graphic;
		if (
			!graphic ||
			graphic.path !== target.graphic?.path ||
			current.caption !== target.caption
		)
			throw invalid();
		if (graphic.path !== asset)
			changes.push({
				path: current.path,
				source: index.documents.get(texPathKey(current.path)) ?? "",
				from: graphic.from,
				to: graphic.to,
				insert: asset,
			});
	} else {
		if (
			!caption.trim() ||
			index.labels.some((label) => label.key === "fig:agentero-method") ||
			findFigures(index).some((row) =>
				row.graphic?.path.startsWith("figures/agentero-method-"),
			)
		)
			throw invalid();
		const end = code.search(/\\end\s*\{document\}/);
		if (end <= begin) throw invalid();
		const section = index.outline.find(
			(row) => row.kind === "section" && methodHeading.test(row.title),
		);
		const path = section?.path ?? root;
		const doc = index.documents.get(texPathKey(path)) ?? source;
		const from = section
			? doc
					.split("\n")
					.slice(0, section.line - 1)
					.reduce((n, l) => n + l.length + 1, 0)
			: end;
		if (from > doc.length || (path === root && from <= begin)) throw invalid();
		const env = /\\documentclass\s*\[[^\]]*\btwocolumn\b/.test(code)
			? "figure*"
			: "figure";
		const insert = `\\begin{${env}}[t]
  \\centering
  \\includegraphics[width=\\linewidth]{${asset}}
  \\caption{${escapeLatex(caption.trim())}}
  \\label{fig:agentero-method}
\\end{${env}}

`;
		changes.push({ path, source: doc, from, to: from, insert });
	}
	return changes;
}
