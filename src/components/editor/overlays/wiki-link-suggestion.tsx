"use client";

import {
	CornerDownLeft,
	FileText,
	Hash,
	Highlighter,
	ScanSearch,
	TextQuote,
} from "lucide-react";
import { RangeApi } from "platejs";
import { useEditorRef } from "platejs/react";
import type { MutableRefObject } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FaRegFilePdf } from "react-icons/fa6";
import { useMarkdownDoc } from "@/components/editor/context/markdown-doc-context";
import {
	type CompletionMenuController,
	useCompletionMenu,
} from "@/components/editor/hooks/use-completion-menu";
import { ViewportFloating } from "@/components/ui/viewport-floating";
import { useDebouncedCallback } from "@/hooks/use-debounce";
import { dirnameOf, normalizeSlashes, toVaultRelative } from "@/lib/core/path";
import {
	annotationSnippet,
	listPaperAnnotationSummaries,
	type PaperAnnotationSummary,
	paperAbsFromSourceFile,
	paperAbsFromWikiTarget,
	paperAbsFromWorkspaceTab,
	pdfTabIdForPaper,
	sanitizeAnnotationWikilinkAlias,
	truncateAnnotationPreview,
} from "@/lib/pdf/annotation-ref";
import { annotationsStore } from "@/lib/pdf/annotations-store";
import { joinVaultPath } from "@/lib/vault";
import { vaultStore } from "@/lib/vault/store";
import {
	resolveWikiReference,
	searchWikiLinks,
	type WikiSearchCandidate,
} from "@/lib/wiki";
import {
	addRecentWikiCandidate,
	findWikiCompletionMatch,
	isWikiCompletionSubmitKey,
	narrowExactWikiFileCandidates,
	parseWikiCompletionQuery,
	replaceWikiCompletionToken,
	sameWikiPath,
	type WikiCompletionRequest,
	wikiCompletionCandidateKey,
	wikiCompletionHeadingForSubmit,
	wikiCompletionInsert,
	wikiCompletionUsesPdfHint,
	wikiFileCandidateSecondaryLine,
	wikiTabContinuesCompletion,
	wikiTabKeepsSourceDraft,
} from "@/lib/wiki/completion";
import { useWikiNav } from "@/lib/wiki/nav-context";
import { loadPdfHeadingCandidates } from "@/lib/wiki/pdf-anchor-completion";
import {
	isWikiLinkDraftText,
	isWikiLinkNode,
	parseWikiLinkMarkdown,
	wikiLinkDraftEditableBounds,
	wikiLinkToMarkdown,
} from "@/lib/wiki/wikilink-model";
import { getActiveTabId, getTabs, workspaceStore } from "@/lib/workspace/store";

export type WikiCompletionDraft = {
	raw: string;
	embed: boolean;
	left: number;
	top: number;
};

export type WikiCompletionController = CompletionMenuController;

type WikiLinkSuggestionProps = {
	draft: WikiCompletionDraft | null;
	onClose: () => void;
	onContinue: (raw: string) => void;
	controllerRef: MutableRefObject<WikiCompletionController | null>;
};

type CandidateState = {
	requestKey: string | null;
	items: WikiSearchCandidate[];
};

/** Refinements to a Host-backed search wait for a pause in typing. */
const WIKI_SEARCH_DEBOUNCE_MS = 200;

type AnnotationCandidateMark = Pick<
	PaperAnnotationSummary,
	"id" | "kind" | "page" | "comment" | "quote"
>;

function completionRequestKey(
	request: ReturnType<typeof parseWikiCompletionQuery>,
): string | null {
	if (!request) return null;
	return request.kind === "file"
		? `file\u0000${request.query}`
		: `${request.kind}\u0000${request.target}\u0000${request.query}`;
}

function CandidateIcon({ candidate }: { candidate: WikiSearchCandidate }) {
	const { kind, detail } = candidate;
	if (kind === "alias") return null;
	// Annotation candidates: visual uses magnifier; highlight/划词 uses highlighter.
	if (kind === "annotation") {
		const visual = detail?.includes("visual");
		const Icon = visual ? ScanSearch : Highlighter;
		return (
			<Icon
				className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
				aria-hidden
			/>
		);
	}
	const isPdf =
		kind === "file" && candidate.path.toLowerCase().endsWith(".pdf");
	const Icon =
		kind === "file"
			? isPdf
				? FaRegFilePdf
				: FileText
			: kind === "heading"
				? Hash
				: TextQuote;
	return (
		<Icon
			className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
			aria-hidden
		/>
	);
}

function filterAnnotationQuery(
	query: string,
	label: string,
	id: string,
): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	return `${label} ${id}`.toLowerCase().includes(q);
}

function isRoundTripSafeWikiTarget(value: string): boolean {
	return Boolean(value.trim()) && !/[#|[\]\\`\r\n]/.test(value);
}

/** The resolved document's path is not always valid WikiLink syntax. */
function annotationInsertTarget(
	typedTarget: string,
	resolvedPath: string,
): string {
	const canonical = normalizeSlashes(resolvedPath)
		.replace(/^\/+/, "")
		.replace(/\.(md|mdx|markdown)$/i, "");
	if (isRoundTripSafeWikiTarget(canonical)) return canonical;

	// Prefer the normalized alias or explicit relative path. When neither
	// spelling is safe, keep the authored spelling rather than changing it.
	return normalizeSlashes(typedTarget) || canonical;
}

function relativeNotesTarget(sourcePath: string, paperPath: string): string {
	const from = dirnameOf(sourcePath).split("/").filter(Boolean);
	const to = paperPath.split("/").filter(Boolean);
	let shared = 0;
	while (shared < from.length && from[shared] === to[shared]) shared += 1;
	const prefix = "../".repeat(from.length - shared) || "./";
	return prefix + [...to.slice(shared), "NOTES"].join("/");
}

/** Merge persisted marks with the open PDF's possibly partial live state. */
async function buildAnnotationCandidates(
	query: string,
	target: string,
	paperAbs: string | null,
	pathHint: string,
): Promise<WikiSearchCandidate[]> {
	if (!paperAbs) return [];
	const summaries = await listPaperAnnotationSummaries(paperAbs);
	const marks = new Map<string, AnnotationCandidateMark>(
		summaries.map((mark) => [mark.id, mark]),
	);
	const pdfTabId = pdfTabIdForPaper(paperAbs, getTabs());
	if (pdfTabId) {
		const { highlightsByTab, visualTracesByTab } = annotationsStore.getState();
		for (const mark of visualTracesByTab[pdfTabId] ?? []) {
			marks.set(mark.id, { ...mark, kind: "visual", quote: "" });
		}
		for (const mark of highlightsByTab[pdfTabId] ?? []) {
			marks.set(mark.id, {
				...mark,
				kind: "highlight",
				comment: mark.comment ?? "",
			});
		}
	}
	const out: WikiSearchCandidate[] = [];
	const ordered = [...marks.values()].sort(
		(a, b) => a.page - b.page || a.id.localeCompare(b.id),
	);
	for (const mark of ordered) {
		const preview = truncateAnnotationPreview(annotationSnippet(mark));
		const label = preview || mark.id;
		if (!filterAnnotationQuery(query, label, mark.id)) continue;
		out.push({
			kind: "annotation",
			path: pathHint,
			insertText: `${target}@${mark.id}`,
			label,
			detail: `p.${mark.page} · ${mark.kind === "highlight" ? "highlight" : "visual"}`,
			alias: sanitizeAnnotationWikilinkAlias(preview),
			fragment: { kind: "annotation", id: mark.id },
		});
	}
	return out;
}

/**
 * File and anchor suggestions are Host-backed. Alias completion is local
 * because it only wraps the already selected target with user-authored text.
 */
export function WikiLinkSuggestion({
	draft,
	onClose,
	onContinue,
	controllerRef,
}: WikiLinkSuggestionProps) {
	const { t } = useTranslation("editor");
	const editor = useEditorRef();
	const { filePath } = useMarkdownDoc();
	const wikiNav = useWikiNav();
	// Depend on raw text only — draft position updates must not recreate the
	// request object or we re-fetch and snap selection back to 0.
	const draftRaw = draft?.raw ?? null;
	const request = useMemo(
		() => (draftRaw != null ? parseWikiCompletionQuery(draftRaw) : null),
		[draftRaw],
	);
	const requestKey = completionRequestKey(request);
	/**
	 * Host-backed searches (file / heading / annotation) are debounced so a
	 * keystroke burst fires one `wiki_search` instead of one per key. The
	 * initial trigger (empty query) and local alias completion stay immediate
	 * so the menu opens without lag.
	 */
	const [fetchRequest, setFetchRequest] = useState(request);
	const scheduleFetch = useDebouncedCallback(
		(next: WikiCompletionRequest) => setFetchRequest(next),
		WIKI_SEARCH_DEBOUNCE_MS,
	);
	useEffect(() => {
		if (!request || request.kind === "alias" || request.query === "") {
			scheduleFetch.cancel();
			setFetchRequest(request);
			return;
		}
		scheduleFetch(request);
		return () => scheduleFetch.cancel();
	}, [request, scheduleFetch]);
	const fetchRequestKey = completionRequestKey(fetchRequest);
	/** True while a debounced refinement has not been fetched yet. */
	const fetchPending = requestKey !== fetchRequestKey;
	const [candidateState, setCandidateState] = useState<CandidateState>({
		requestKey: null,
		items: [],
	});
	// A debounced query may still show matches for the same paper, never a
	// previous paper's marks after the annotation target has changed.
	const staleAnnotationTarget =
		request?.kind === "annotation" &&
		(fetchRequest?.kind !== "annotation" ||
			fetchRequest.target !== request.target);
	const candidates =
		!staleAnnotationTarget && candidateState.requestKey === fetchRequestKey
			? candidateState.items
			: [];
	const candidatesRef = useRef(candidates);
	candidatesRef.current = candidates;
	const [recentCandidates, setRecentCandidates] = useState<
		WikiSearchCandidate[]
	>([]);
	const [loading, setLoading] = useState(false);
	useEffect(() => {
		if (!fetchRequest) {
			setCandidateState({ requestKey: null, items: [] });
			setLoading(false);
			return;
		}
		if (fetchRequest.kind === "alias") {
			setCandidateState({
				requestKey: fetchRequestKey,
				items: [
					{
						kind: "alias",
						path: fetchRequest.target,
						insertText: fetchRequest.target,
						label: fetchRequest.query,
						detail: fetchRequest.target,
						alias: fetchRequest.query || undefined,
					},
				],
			});
			setLoading(false);
			return;
		}
		const vaultPath = wikiNav?.vaultPath;
		if (!vaultPath || !filePath) {
			setCandidateState({ requestKey: null, items: [] });
			setLoading(false);
			return;
		}
		let cancelled = false;
		setLoading(true);
		void (async () => {
			try {
				if (fetchRequest.kind === "file") {
					const results = await searchWikiLinks(vaultPath, fetchRequest.query, {
						kind: "file",
					});
					if (!cancelled) {
						const matching = narrowExactWikiFileCandidates(
							results.filter((candidate) => candidate.kind === "file"),
							fetchRequest.query,
						);
						if (!fetchRequest.query) {
							const byKey = new Map(
								matching.map((candidate) => [
									wikiCompletionCandidateKey(candidate),
									candidate,
								]),
							);
							const recent = recentCandidates.flatMap((candidate) => {
								const current = byKey.get(
									wikiCompletionCandidateKey(candidate),
								);
								return current ? [current] : [];
							});
							setCandidateState({
								requestKey: fetchRequestKey,
								items: recent.length ? recent : matching,
							});
							return;
						}
						setCandidateState({ requestKey: fetchRequestKey, items: matching });
					}
					return;
				}
				// Annotation completion is frontend-backed (marks live outside the
				// Markdown wiki index). Merge the live and saved marks for one paper.
				if (fetchRequest.kind === "annotation") {
					let paperAbs: string | null = null;
					let pathHint = toVaultRelative(vaultPath, filePath);
					let { target } = fetchRequest;
					if (target) {
						// An empty canonical annotation fragment asks the Host to
						// resolve the paper with annotation rules, without a mark id.
						// A matched document is returned with an invalid fragment.
						const resolved = await resolveWikiReference(
							vaultPath,
							filePath,
							`${target}#@`,
						);
						if (cancelled) return;
						if (
							resolved?.status === "invalidFragment" &&
							resolved.occurrence.fragment?.kind === "annotation" &&
							resolved.targetPath
						) {
							pathHint = resolved.targetPath;
							paperAbs = paperAbsFromWikiTarget(vaultPath, pathHint);
							target = annotationInsertTarget(target, pathHint);
						}
					} else {
						const { paperFolders } = vaultStore.getState();
						const tab = workspaceStore
							.getState()
							.tabs.find((item) => item.id === getActiveTabId());
						paperAbs =
							paperAbsFromSourceFile(filePath, paperFolders) ??
							paperAbsFromWorkspaceTab(tab ?? null, vaultPath, paperFolders);
						if (paperAbs) {
							const paperRel = toVaultRelative(vaultPath, paperAbs);
							paperAbs = joinVaultPath(vaultPath, paperRel);
							// Bare @id resolves to the source file. Other notes in the
							// paper need an explicit NOTES destination to open the mark.
							const notesPath = `${paperRel}/NOTES.md`;
							if (pathHint !== notesPath) {
								target = annotationInsertTarget(
									relativeNotesTarget(pathHint, paperRel),
									notesPath,
								);
							}
							pathHint = notesPath;
						}
					}
					const items = await buildAnnotationCandidates(
						fetchRequest.query,
						target,
						paperAbs,
						pathHint,
					);
					if (!cancelled) {
						setCandidateState({ requestKey: fetchRequestKey, items });
					}
					return;
				}

				// Resolve only the file portion before searching its anchors.
				// An empty target intentionally resolves to the source document, so
				// the initial `[[#` / `[[^` trigger can list every local anchor.
				const resolved = await resolveWikiReference(
					vaultPath,
					filePath,
					fetchRequest.target,
				);
				if (
					cancelled ||
					!resolved?.targetPath ||
					resolved.status === "ambiguous"
				) {
					if (!cancelled) {
						setCandidateState({ requestKey: fetchRequestKey, items: [] });
					}
					return;
				}
				// Only a PDF target reads layout.json. A Markdown path, including
				// one typed as `NOTES.md#`, stays on the in-memory heading index.
				if (
					fetchRequest.kind === "heading" &&
					resolved.targetPath.toLowerCase().endsWith(".pdf")
				) {
					const items = await loadPdfHeadingCandidates({
						vaultPath,
						pdfRelPath: resolved.targetPath,
						query: fetchRequest.query,
					});
					if (!cancelled) {
						setCandidateState({ requestKey: fetchRequestKey, items });
					}
					return;
				}
				const results = await searchWikiLinks(vaultPath, fetchRequest.query, {
					path: resolved.targetPath,
					kind: fetchRequest.kind,
				});
				if (!cancelled) {
					setCandidateState({
						requestKey: fetchRequestKey,
						items: results.filter(
							(candidate) =>
								candidate.kind === fetchRequest.kind &&
								sameWikiPath(candidate.path, resolved.targetPath ?? ""),
						),
					});
				}
			} catch {
				if (!cancelled)
					setCandidateState({ requestKey: fetchRequestKey, items: [] });
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [
		filePath,
		recentCandidates,
		fetchRequest,
		fetchRequestKey,
		wikiNav?.vaultPath,
	]);

	const selectCandidateRef = useRef<
		(candidate: WikiSearchCandidate, submitKey: "Enter" | "Tab") => boolean
	>(() => false);

	const { selectedIndex, setSelectedIndex, listRef } = useCompletionMenu({
		items: candidates,
		open: Boolean(draft),
		resetKey: requestKey,
		onClose,
		controllerRef,
		onSubmitKey: (event, candidate) => {
			if (!isWikiCompletionSubmitKey(event.key) || !candidate) return false;
			if (
				selectCandidateRef.current(
					candidate,
					event.key === "Tab" ? "Tab" : "Enter",
				)
			) {
				event.preventDefault();
				return true;
			}
			// An alias trigger with an empty query has nothing to confirm, but the
			// key must not reach the editor and split the token.
			if (request?.kind === "alias" && !request.query) {
				event.preventDefault();
				return true;
			}
			return false;
		},
	});

	const selectCandidate = useCallback(
		(candidate: WikiSearchCandidate, submitKey: "Enter" | "Tab" = "Enter") => {
			if (!draft || !request || candidate.kind !== request.kind) return false;
			if (request.kind === "alias" && !request.query) return false;
			const selection = editor.selection;
			if (!selection || !RangeApi.isCollapsed(selection)) return false;
			const entry = editor.api.node(selection.anchor.path);
			const leaf = entry?.[0];
			if (!leaf || typeof (leaf as { text?: unknown }).text !== "string") {
				return false;
			}
			const match = findWikiCompletionMatch(
				(leaf as { text: string }).text,
				selection.anchor.offset,
				draft.raw,
				draft.embed,
			);
			if (!match) return false;
			const start = {
				path: selection.anchor.path,
				offset: match.start,
			};
			const end = {
				path: selection.anchor.path,
				offset: match.end,
			};
			const insert = wikiCompletionHeadingForSubmit(
				wikiCompletionInsert(candidate, request),
				candidate,
				submitKey,
			);
			const markdown = wikiLinkToMarkdown({
				value: insert.target,
				heading: insert.heading,
				alias: insert.alias,
				embed: draft.embed,
			});
			const parsed = parseWikiLinkMarkdown(markdown);
			if (submitKey === "Enter" && !parsed) return false;
			const parentEntry = editor.api.parent(selection.anchor.path);
			const stableLinkPath =
				parentEntry && isWikiLinkNode(parentEntry[0]) ? parentEntry[1] : null;
			const remember = () => {
				setRecentCandidates((recent) =>
					addRecentWikiCandidate(recent, candidate),
				);
			};
			const continueTab = () => {
				const bounds = wikiLinkDraftEditableBounds(markdown);
				const nextRaw = markdown.slice(bounds.start, bounds.end);
				const nextRequest = parseWikiCompletionQuery(nextRaw);
				if (wikiTabContinuesCompletion(candidate, nextRequest)) {
					setCandidateState({
						requestKey: completionRequestKey(nextRequest),
						items: [candidate],
					});
					setSelectedIndex(0);
					onContinue(nextRaw);
				} else {
					onClose();
				}
			};
			// `[[file.pdf#2#]]` is not a finished link. Replace the token in
			// place: deleting the leaf first, then bailing because parse fails,
			// clears the whole input.
			if (submitKey === "Tab" && wikiTabKeepsSourceDraft(markdown)) {
				replaceWikiCompletionToken(
					editor,
					{ anchor: start, focus: end },
					markdown,
				);
				continueTab();
				remember();
				return true;
			}
			// Do not null controllerRef here. The layout effect only binds once
			// (stable identity); clearing it permanently kills ↑/↓/Enter until
			// remount. Closed menus are ignored via draftRef.current === null.
			if (stableLinkPath) {
				if (!parsed) return false;
				// Delete and write back in one batch. An empty inline is removed
				// as soon as normalization runs, which drops the link if the
				// replacement happens later.
				editor.tf.withoutNormalizing(() => {
					editor.tf.delete({ at: { anchor: start, focus: end } });
					editor.tf.insertText(markdown);
					editor.tf.setNodes(
						{
							value: parsed.value,
							heading: parsed.heading,
							alias: parsed.alias ?? undefined,
							embed: parsed.embed === true ? true : undefined,
						},
						{ at: stableLinkPath },
					);
				});
				if (submitKey === "Tab") {
					const point = {
						path: selection.anchor.path,
						offset: wikiLinkDraftEditableBounds(markdown).end,
					};
					editor.tf.select({ anchor: point, focus: point });
					continueTab();
				} else {
					const after = editor.api.after(stableLinkPath);
					if (after) editor.tf.select(after);
					onClose();
				}
				remember();
				return true;
			}
			if (submitKey === "Enter" && !parsed) return false;
			editor.tf.withoutNormalizing(() => {
				editor.tf.delete({ at: { anchor: start, focus: end } });
				const remainder = editor.api.node(start.path);
				if (remainder && isWikiLinkDraftText(remainder[0])) {
					editor.tf.unsetNodes("wikiLinkDraft", { at: remainder[1] });
				}
				if (submitKey === "Tab") {
					editor.tf.insertNodes({ text: markdown, wikiLinkDraft: true });
				} else if (parsed) {
					editor.tf.insertNodes([parsed, { text: "" }]);
				}
			});
			if (submitKey === "Tab") {
				editor.tf.move({ distance: 2, reverse: true });
				continueTab();
			} else {
				onClose();
			}
			remember();
			return true;
		},
		[draft, editor, onClose, onContinue, request, setSelectedIndex],
	);
	selectCandidateRef.current = selectCandidate;

	if (!draft || !request) return null;
	const pdfHint = wikiCompletionUsesPdfHint(
		request,
		candidates[selectedIndex] ?? null,
	);
	return (
		<ViewportFloating
			point={{ x: draft.left, y: draft.top }}
			className="z-50 flex w-96 flex-col overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-overlay ring-1 ring-foreground/10"
			data-editor-completion="wiki"
		>
			<div
				ref={listRef}
				className="max-h-56 overflow-y-auto p-1"
				role="listbox"
				aria-label={t("wikiCompletion.label")}
			>
				{loading || fetchPending ? (
					<p className="px-2 py-1.5 text-muted-foreground text-xs">
						{t("wikiCompletion.loading")}
					</p>
				) : null}
				{!loading && !fetchPending && !candidates.length ? (
					<p className="px-2 py-1.5 text-muted-foreground text-xs">
						{t("wikiCompletion.empty")}
					</p>
				) : null}
				{candidates.map((candidate, index) => {
					// File hits (basename or frontmatter alias): secondary line is path.
					// Other kinds use host `detail`.
					const detail = wikiFileCandidateSecondaryLine(candidate);
					const isAliasPlaceholder =
						candidate.kind === "alias" && !candidate.label;
					return (
						<button
							key={`${candidate.kind}:${candidate.path}:${candidate.insertText}:${candidate.alias ?? ""}`}
							type="button"
							role="option"
							tabIndex={-1}
							aria-selected={index === selectedIndex}
							className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left text-xs outline-none ${
								index === selectedIndex
									? "bg-accent text-accent-foreground"
									: "hover:bg-accent/60"
							}`}
							onMouseDown={(event) => event.preventDefault()}
							onClick={() => selectCandidate(candidate)}
						>
							<CandidateIcon candidate={candidate} />
							<span className="min-w-0 flex-1">
								<span
									className={`block truncate font-medium ${
										isAliasPlaceholder ? "text-muted-foreground" : ""
									}`}
								>
									{isAliasPlaceholder
										? t("wikiCompletion.displayName")
										: candidate.label}
								</span>
								{detail ? (
									<span
										className="block truncate text-muted-foreground"
										title={detail}
									>
										{detail}
									</span>
								) : null}
							</span>
							{candidate.kind === "alias" ? (
								<CornerDownLeft
									className="mt-2 size-4 shrink-0 text-muted-foreground"
									aria-hidden
								/>
							) : null}
						</button>
					);
				})}
			</div>
			<p className="shrink-0 border-t px-2 py-1.5 text-caption text-muted-foreground text-center leading-4">
				{t(
					pdfHint
						? "wikiCompletion.syntaxHintPdf"
						: "wikiCompletion.syntaxHint",
				)}
			</p>
		</ViewportFloating>
	);
}
