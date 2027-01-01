import { latexLanguage } from "codemirror-lang-latex";
import { events } from "@/generated/bindings";
import i18n from "@/i18n";
import {
	canApplyReviewEdit,
	locateReviewQuote,
	type ReviewFinding,
	reviewQuote,
} from "@/lib/agent/paper-review";
import type { SwarmSnapshot } from "@/lib/agent/swarm-types";
import { matchesVault, normalizePath } from "@/lib/core/path";
import { localFileToArrayBuffer } from "@/lib/paper/media";
import { withBackgroundPdfDocument } from "@/lib/pdf/background-engine";
import type { PdfNavigationRegion } from "@/lib/pdf/pending-pdf-page";
import { unionNormalizedRegions } from "@/lib/pdf/region";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";
import {
	addTexComment,
	commentFileKey,
	loadTexComments,
	texCommentStore,
} from "@/lib/tex/comment-store";
import { resolveTexInputPath } from "@/lib/tex/outline";
import { isTexPath } from "@/lib/tex/project";
import {
	invalidateTexProjectIndex,
	loadTexProjectIndex,
	subscribeTexBuffers,
	texPathKey,
} from "@/lib/tex/project-index";
import { texGroup, texSourceCode } from "@/lib/tex/source";
import { readVaultFile } from "@/lib/vault/fs";
import {
	isValidVaultEntryName,
	joinVaultPath,
	vaultRelativePath,
} from "@/lib/vault/path";
import { isPdfPath } from "@/lib/vault/path-kinds";
import { currentVaultSession } from "@/lib/vault/store";
import { persistTextFile } from "@/lib/workspace/persistence";
import {
	getTexEditor,
	navigateTexSource,
	previewTexRange,
} from "@/lib/workspace/tex/editor-navigation";
import { flushTextEditorFor } from "@/lib/workspace/text-editor-flush";
import { readWritingAudit } from "@/lib/writing/citation-audit";

const invalid = () => new Error(i18n.t("agent:paperReview.sourceError"));
const changed = () => new Error(i18n.t("agent:paperReview.changed"));

function sourcePath(vault: string, relative?: string) {
	if (
		!relative?.split("/").every(isValidVaultEntryName) ||
		/[:\\\0]/.test(relative) ||
		(!isPdfPath(relative) && !isTexPath(relative))
	)
		throw invalid();
	return joinVaultPath(vault, relative);
}

// A best-effort mask, always available for author inspection before dispatch.
function redact(text: string) {
	return text
		.replace(
			/(?:https?:\/\/|www\.)[^\s{}]+|[^\s{}]+@[^\s{}]+|arxiv:\s*\d{4}\.\d+(?:v\d+)?/gi,
			"[…]",
		)
		.replace(
			/^.*(?:accepted (?:at|by|for)|published as a conference paper|preprint submitted to|under review as).*$/gim,
			"",
		)
		.trim();
}

// Use the same balanced TeX groups as the citation parser. Author lists
// often nest affiliations and \thanks several levels deep.
function maskTexMetadata(code: string) {
	const commands =
		/\\(?:author|affil(?:iation)?|address|institution|email|thanks|title|date|institute|icmlauthor|icmlaffiliation|includegraphics|bibliography|addbibresource|url|footnotetext|orcid(?:link|id)?|funding|correspondingauthor)\*?\s*(?:\[[^\]]*\]\s*)?(?=\{)/gi;
	let output = "";
	let cursor = 0;
	for (const match of code.matchAll(commands)) {
		if (match.index < cursor) continue;
		const group = texGroup(code, match.index + match[0].length, "{", "}");
		output += code.slice(cursor, match.index);
		if (!group) return output;
		cursor = group.end;
		if (/^\\(?:bibliography|addbibresource)/i.test(match[0]))
			output += "[bibliography declared, files omitted]";
		if (/^\\includegraphics/i.test(match[0])) output += "[image omitted]";
		if (
			/^\\(?:icmlaffiliation|icmlauthor|correspondingauthor)/i.test(match[0])
		) {
			const start =
				cursor + (code.slice(cursor).match(/^\s*/)?.[0].length ?? 0);
			cursor = texGroup(code, start, "{", "}")?.end ?? cursor;
		}
	}
	return output + code.slice(cursor);
}

export function blindTex(
	raw: string,
	resolveInput?: (name: string) => string | undefined,
) {
	const code = texSourceCode(raw);
	const [first, body] = code.split(/\\begin\s*\{document\}/, 2);
	const include = /\\(?:input|include|subfile)\s*\{([^{}]+)\}/g;
	// Preserve the order of anonymous includes, including those before maketitle.
	const before =
		body === undefined
			? ""
			: [...first.matchAll(include)].map((m) => m[0]).join("\n");
	return redact(
		maskTexMetadata([before, body ?? first].join("\n"))
			.replace(include, (_, name: string) => {
				const id = resolveInput?.(name);
				return id ? `[include ${id}]` : "";
			})
			.replace(
				/\\begin\{(?:acknowledg(?:e)?ments?|acks|icmlauthorlist)\}[\s\S]*?\\end\{(?:acknowledg(?:e)?ments?|acks|icmlauthorlist)\}/gi,
				"",
			)
			.replace(
				/\\(?:sub)*section\*?\s*\{\s*(?:acknowledg(?:e)?ments?|funding|致谢)\s*\}[\s\S]*?(?=\\(?:section|appendix|bibliography|end\{document\})|$)/gi,
				"",
			)
			.replace(/[ \t]+$/gm, "")
			.replace(/\n{3,}/g, "\n\n"),
	);
}

// The preview needs every page. Ledger refreshes only need the cited pages,
// and glyphs are read only for the one passage the author explicitly opens.
type ReviewText = { texts: string[]; region?: PdfNavigationRegion };
async function pdfText(
	path: string,
	signal: AbortSignal,
	pages?: Set<number>,
	quote?: string,
): Promise<ReviewText> {
	const content = await localFileToArrayBuffer(path);
	if (!content) throw invalid();
	return withBackgroundPdfDocument(
		{ id: crypto.randomUUID(), content },
		signal,
		async (engine, doc) => {
			const texts: string[] = [];
			for (const { index } of doc.pages) {
				if (pages && !pages.has(index)) continue;
				signal.throwIfAborted();
				const text = await engine.extractText(doc, [index]).toPromise();
				// PDFium uses U+FFFE for a discretionary line-break hyphen.
				texts[index] = text
					.replace(/[\ufffe\u00ad]/gu, "")
					.replace(/\r\n?/g, "\n");
				const anchor = quote && locateReviewQuote(texts[index], quote);
				if (!anchor || !quote) continue;
				try {
					const { locateSelectionGlyphs, readSelectionGlyphs } = await import(
						"@/lib/pdf/layout/layout-sentence-selection"
					);
					const { width, height } = doc.pages[index].size;
					const glyphs = await readSelectionGlyphs(
						engine,
						doc,
						index,
						() => !signal.aborted,
					);
					const rects = locateSelectionGlyphs(
						{
							pageIndex: index,
							bbox: { x: 0, y: 0, w: 1, h: 1 },
							locateText: quote,
							blockText: texts[index],
							precedingParts: [texts[index].slice(0, anchor.from)],
							wholeBlock: false,
						},
						glyphs.map((g) => ({ ...g, text: g.text.replace(/\ufffe/gu, "") })),
						width,
						height,
					);
					const bbox = unionNormalizedRegions(
						rects.map(({ origin, size }) => ({
							x: origin.x / width,
							y: origin.y / height,
							w: size.width / width,
							h: size.height / height,
						})),
					);
					if (bbox?.w && bbox.h)
						return {
							texts,
							region: { id: crypto.randomUUID(), pageIndex: index, bbox },
						};
				} catch {
					// A verified page remains navigable without glyph geometry.
					signal.throwIfAborted();
				}
			}
			return { texts };
		},
	);
}

export async function reviewSource(
	vault: string,
	path: string,
	signal: AbortSignal,
) {
	const relative = vaultRelativePath(vault, path);
	if (!relative) throw invalid();
	const absolute = sourcePath(vault, relative);
	const pdf = isPdfPath(absolute);
	const paths: string[] = [];
	const sections: string[] = [];
	let audit = "";
	let skipped = 0;
	if (pdf) {
		paths.push(relative);
		const { texts: pages } = await pdfText(absolute, signal);
		pages.forEach((raw, i) => {
			let body = raw;
			if (!i) body = body.replace(/^[\s\S]*?(?=\babstract\b|摘\s*要)/i, "");
			body = redact(
				body.replace(
					/^\s*(?:acknowledg(?:e)?ments?|致谢)\s*$[\s\S]*?(?=^\s*(?:references|appendix)\b|(?![\s\S]))/gim,
					"",
				),
			);
			if (body) sections.push(`[P${i + 1}]\n${body}`);
			else skipped++;
		});
	} else {
		invalidateTexProjectIndex();
		const index = await loadTexProjectIndex(absolute);
		const files = [
			index.rootPath,
			...index.texFiles.filter(
				(file) => texPathKey(file) !== texPathKey(index.rootPath),
			),
		];
		const ids = new Map(
			files.map((file, i) => [texPathKey(file), `S${i + 1}`]),
		);
		for (const file of files) {
			const rel = vaultRelativePath(vault, file);
			if (!rel || !isTexPath(file)) throw invalid();
			sourcePath(vault, rel);
			const body = blindTex(
				index.documents.get(texPathKey(file)) ?? "",
				(name) =>
					ids.get(texPathKey(resolveTexInputPath(index.rootPath, name))) ??
					ids.get(texPathKey(resolveTexInputPath(file, name))),
			);
			paths.push(rel);
			if (body) sections.push(`[S${paths.length}]\n${body}`);
			else skipped++;
		}
		signal.throwIfAborted();
		const result = await readWritingAudit(vault, paths[0]).catch(() => null);
		// Without editable BibTeX entries, a compiled .bbl may supply the
		// whole reference list. Do not infer missing citations from it.
		if (result?.citations.length) {
			const t = i18n.getFixedT(null, "citationAudit");
			const issues = result.structure.flatMap(({ kind, key }) =>
				kind === "missing-key" || kind === "duplicate-key"
					? [`${t(`structureKind.${kind}`)} · ${key}`]
					: [],
			);
			const checks =
				result.sidecar?.entries
					?.filter((e) => e.status !== "verified")
					.map((e) => `${t(`checkFlag.${e.status}`)} · ${e.citationId}`) ?? [];
			const flags = [...issues, ...checks];
			audit = [
				i18n.t("agent:paperReview.references", {
					count: result.citations.length,
				}),
				result.sidecar?.generatedAt,
				...flags.slice(0, 15),
				flags.length > 15 ? "…" : null,
			]
				.filter(Boolean)
				.join("\n");
		}
	}
	signal.throwIfAborted();
	const input = sections.join("\n\n");
	validateReviewInput(input);
	return { paths, input, pdf, count: sections.length, skipped, audit };
}

export function validateReviewInput(input: string) {
	if (input.replace(/\[[^\]\n]+\]|\\\w+|[^\p{L}]/gu, "").length < 60)
		throw invalid();
	if (new TextEncoder().encode(input).length > 512 * 1024)
		throw new Error(i18n.t("agent:paperReview.tooLong"));
}

function resolveReviewFile(swarm: SwarmSnapshot, item: ReviewFinding) {
	const session = currentVaultSession();
	const vault = session.vaultPath;
	if (!vault || !matchesVault(vault, swarm.vaultPath)) throw invalid();
	const pdf = item.source.startsWith("P");
	const index = Number(item.source.slice(1));
	const path = sourcePath(vault, swarm.sourcePaths?.[pdf ? 0 : index - 1]);
	if (pdf !== isPdfPath(path)) throw invalid();
	return { path, session, vault, index, pdf };
}

export function reviewSelection(swarm: SwarmSnapshot, item: ReviewFinding) {
	const { path, pdf } = resolveReviewFile(swarm, item);
	if (pdf) return "";
	const state = getTexEditor(path)?.state;
	if (!state) return "";
	const { from, to } = state.selection.main;
	return state.doc.sliceString(from, to).trim();
}

export async function readReviewAnchor(
	swarm: SwarmSnapshot,
	item: ReviewFinding,
	options?: {
		cache?: Map<string, Promise<ReviewText>>;
		pages?: Set<number>;
		highlight?: boolean;
	},
) {
	const { path, session, vault, index, pdf } = resolveReviewFile(swarm, item);
	let files = options?.cache?.get(path);
	if (!files) {
		files = pdf
			? pdfText(
					path,
					session.signal,
					options?.pages ?? new Set([index - 1]),
					options?.highlight ? reviewQuote(item) : undefined,
				)
			: Promise.resolve(
					getTexEditor(path)?.state.doc.toString() ?? readVaultFile(path),
				).then((text) => ({ texts: [text] }));
		options?.cache?.set(path, files);
	}
	const { texts, region } = await files;
	const doc = texts[pdf ? index - 1 : 0];
	session.signal.throwIfAborted();
	const anchor = doc && locateReviewQuote(doc, reviewQuote(item));
	if (!anchor) throw changed();
	return { ...anchor, doc, path, vault, region, page: pdf ? index : null };
}

export function previewReviewEvidence(
	swarm: SwarmSnapshot,
	item: ReviewFinding,
) {
	const { path, pdf } = resolveReviewFile(swarm, item);
	const doc = !pdf && getTexEditor(path)?.state.doc;
	if (!doc) return;
	const match = locateReviewQuote(doc.toString(), reviewQuote(item));
	if (match)
		previewTexRange(path, match.from, doc.sliceString(match.from, match.to));
}

export async function inspectReviewEvidence(
	swarm: SwarmSnapshot,
	item: ReviewFinding,
	annotate = false,
) {
	const session = currentVaultSession();
	const anchor = await readReviewAnchor(swarm, item, { highlight: true });
	const { path, doc, from, to, page, line, column } = anchor;
	if (page) {
		const { openCitation } = await import(
			"@/lib/workspace/actions/citation-actions"
		);
		session.signal.throwIfAborted();
		openCitation(`${swarm.sourcePaths?.[0]}#page=${page}`, anchor.region);
		return;
	}
	if (annotate) {
		await loadTexComments();
		session.signal.throwIfAborted();
		if (
			(getTexEditor(path)?.state.doc.toString() ??
				(await readVaultFile(path))) !== doc
		)
			throw changed();
		session.signal.throwIfAborted();
		const file = commentFileKey(path);
		const body = `[${item.id}] ${item.issue}\n${item.action}\n${item.check}`;
		if (
			!texCommentStore
				.getState()
				.threads.some(
					(thread) =>
						thread.file === file &&
						thread.from === from &&
						thread.messages[0]?.body === body,
				)
		) {
			addTexComment(file, doc, from, to, body);
		}
	}
	navigateTexSource(path, line, column, {
		projectRoot: sourcePath(anchor.vault, swarm.sourcePaths?.[0]),
		selectText: doc.slice(from, to),
	});
}

// A literal string can also be a label, a macro argument, a table entry or
// a comment. Accept only ordinary prose in the existing LaTeX syntax tree.
export function reviewEditText(
	item: ReviewFinding,
	doc: string,
	from: number,
	to: number,
	trees?: Map<string, ReturnType<typeof latexLanguage.parser.parse>>,
) {
	if (
		!canApplyReviewEdit(item) ||
		!item.replacement ||
		doc.slice(from, to) !== item.quote
	)
		return null;
	const begin = /\\begin\s*\{document\}/.exec(doc);
	if (begin && from < begin.index) return null;
	// Several findings commonly refer to the same manuscript. Only share a
	// parse within this refresh. The write path always reads and parses afresh.
	const tree = trees?.get(doc) ?? latexLanguage.parser.parse(doc);
	trees?.set(doc, tree);
	for (const pos of [from, to - 1]) {
		let node = tree.resolveInner(pos, 1);
		if (node.name !== "Normal") return null;
		while (node.parent) {
			node = node.parent;
			if (
				node.name === "Environment" &&
				/^\\begin\s*\{(?:abstract|quote|quotation|itemize|enumerate)\}/.test(
					doc.slice(node.from, node.from + 45),
				)
			)
				continue;
			if (
				!/^(?:LaTeX|Text|Content|(?:Sub)*Section|Paragraph|Chapter|DocumentEnvironment|KnownEnvironment)$/i.test(
					node.name,
				)
			)
				return null;
		}
	}
	const next = doc.slice(0, from) + item.replacement + doc.slice(to);
	return locateReviewQuote(next, item.replacement)?.from === from ? next : null;
}

/** Only the author-confirmed, literal prose span can change. */
export async function applyReviewEdit(
	swarm: SwarmSnapshot,
	item: ReviewFinding,
) {
	if (!item.replacement || item.status !== "accepted") throw changed();
	const { path, doc, from, to, exact, page } = await readReviewAnchor(
		swarm,
		item,
	);
	const next = !page && exact && reviewEditText(item, doc, from, to);
	if (!next) throw changed();
	const editor = getTexEditor(path);
	if (editor) {
		if (editor.state.readOnly || editor.state.doc.toString() !== doc)
			throw changed();
		editor.dispatch({
			changes: { from, to, insert: item.replacement },
			userEvent: "input.review",
		});
		if (
			!(await flushTextEditorFor(path)) ||
			editor.state.doc.toString() !== next
		)
			throw changed();
	} else if (!(await persistTextFile(path, next, doc))) throw changed();
	invalidateTexProjectIndex();
}

export type ReviewLocation = {
	line: number;
	page: number | null;
	editable: boolean;
	stale: boolean;
};
export async function reviewLocations(
	swarm: SwarmSnapshot,
	items: ReviewFinding[],
) {
	const results: Record<string, ReviewLocation | null> = {};
	const cache = new Map<string, Promise<ReviewText>>();
	const pages = new Set(items.map((f) => Number(f.source.slice(1)) - 1));
	const trees = new Map<
		string,
		ReturnType<typeof latexLanguage.parser.parse>
	>();
	await Promise.all(
		items.map(async (item) => {
			try {
				const { line, page, exact, doc, from, to } = await readReviewAnchor(
					swarm,
					item,
					{ cache, pages },
				);
				results[item.id] = {
					line,
					page,
					editable:
						!page && exact && !!reviewEditText(item, doc, from, to, trees),
					stale: !!item.passage && !exact,
				};
			} catch {
				results[item.id] = null;
			}
		}),
	);
	return results;
}

// Revalidate on source changes. PDF reviews do not subscribe to keystrokes.
export function watchReviewLocations(
	swarm: SwarmSnapshot,
	items: ReviewFinding[],
	publish: (locations: Record<string, ReviewLocation | null>) => void,
) {
	let generation = 0;
	const refresh = () => {
		const key = ++generation;
		void reviewLocations(swarm, items).then((next) => {
			if (key === generation) publish(next);
		});
	};
	const offBuffers = items.some((item) => item.source.startsWith("S"))
		? subscribeTexBuffers(refresh)
		: undefined;
	const offFiles = listenWindowEventSafe(
		events.vaultFileChanged,
		({ vaultPath, paths }) => {
			if (!matchesVault(vaultPath, swarm.vaultPath)) return;
			if (
				paths.some((path) =>
					swarm.sourcePaths?.includes(
						vaultRelativePath(vaultPath, path) ?? normalizePath(path),
					),
				)
			)
				refresh();
		},
	);
	refresh();
	return () => {
		generation++;
		offBuffers?.();
		offFiles();
	};
}
