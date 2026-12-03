"use client";

import {
	ExternalLink,
	FileText,
	FileType2,
	Highlighter,
	ImageIcon,
	LocateFixed,
	ScanSearch,
	TextQuote,
} from "lucide-react";
import { PlateElement, type PlateElementProps } from "platejs/react";
import {
	type CSSProperties,
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useMarkdownDoc } from "@/components/editor/context/markdown-doc-context";
import {
	useWikiEmbedAncestry,
	WikiEmbedAncestryProvider,
} from "@/components/editor/embeds/ancestry-context";
import { EmbedStatus } from "@/components/editor/embeds/embed-status";
import { useWikiEmbedProjection } from "@/components/editor/embeds/projection-context";
import { WikiAnnotationEmbed } from "@/components/editor/embeds/wiki-annotation-embed";
import { useMarkdownExportMode } from "@/components/editor/markdown-export-mode-context";
import { useSettings } from "@/hooks/use-app-stores";
import { useInView } from "@/hooks/use-in-view";
import { errorText } from "@/lib/core/error";
import { createKeyedCache } from "@/lib/core/keyed-cache";
import { normalizeRelPath, toVaultRelative } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import type { AnnotationRefKind } from "@/lib/pdf/annotation-ref";
import { useUiScale } from "@/lib/settings";
import { joinVaultPath } from "@/lib/vault";
import {
	navFromResolvedLink,
	readWikiEmbed,
	resolveWikiTarget,
	splitAnnotationSugar,
	type WikiEmbedResponse,
} from "@/lib/wiki";
import {
	MAX_WIKI_EMBED_DEPTH,
	wikiEmbedBoundary,
	wikiEmbedKey,
	wikiEmbedResponseKind,
} from "@/lib/wiki/embed";
import { subscribeWikiEmbedTarget } from "@/lib/wiki/embed-refresh";
import { useWikiNav } from "@/lib/wiki/nav-context";
import type { WikiSlateNode } from "@/lib/wiki/wikilink-model";

const WikiAttachmentEmbed = lazy(async () => {
	const module = await import(
		"@/components/editor/embeds/wiki-attachment-embed"
	);
	return { default: module.WikiAttachmentEmbed };
});

const EMBED_HEADER_ACTION_CLASS =
	"inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-muted-foreground text-xs hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

type EmbedLoadState =
	| { kind: "loading" }
	| { kind: "ready"; response: WikiEmbedResponse; key: string }
	| {
			kind:
				| "missing"
				| "ambiguous"
				| "invalidFragment"
				| "unsupported"
				| "error";
			response?: WikiEmbedResponse;
			detail?: string;
	  };

type CachedEmbedLoad = {
	requestKey: string | null;
	state: EmbedLoadState;
};

const embedCache = createKeyedCache<EmbedLoadState>({
	limit: 128,
	// Never cache terminal "not found" results: cold-start races (index not
	// ready yet) must be allowed to succeed on the next mount/retry instead of
	// permanently showing "找不到嵌入的笔记".
	shouldRetain: (state) =>
		state.kind !== "error" &&
		state.kind !== "loading" &&
		state.kind !== "missing" &&
		state.kind !== "ambiguous",
});

function embedRequestKey(
	vaultPath: string | null | undefined,
	sourcePath: string | null,
	target: string,
	targetRevision: number,
): string | null {
	if (!vaultPath || !sourcePath) return null;
	return JSON.stringify([vaultPath, sourcePath, target, targetRevision]);
}

/** Request key without revision — same embed identity across marks/file reloads. */
function embedIdentityKey(
	vaultPath: string | null | undefined,
	sourcePath: string | null,
	target: string,
): string | null {
	if (!vaultPath || !sourcePath) return null;
	return JSON.stringify([vaultPath, sourcePath, target]);
}

function stateFromResponse(response: WikiEmbedResponse): EmbedLoadState {
	const kind = wikiEmbedResponseKind(response);
	return kind === "ready"
		? { kind, response, key: wikiEmbedKey(response.link) }
		: { kind, response };
}

/**
 * When Host resolve returns `missing` for a `path@annotId` token (cold-start
 * race, escaped id, or path-like relative mishap), recover via client sugar
 * parse + vault file list so annotation embeds still open.
 */
function recoverAnnotationEmbed(
	target: string,
	files: string[],
	vaultPath: string,
	sourcePath: string,
): WikiEmbedResponse | null {
	const sugar = splitAnnotationSugar(target);
	if (!sugar) return null;
	const source = toVaultRelative(vaultPath, sourcePath);
	const raw = sugar.target.trim();
	const qualified = /[\\/]/.test(raw);
	const normalized = normalizeRelPath(raw);
	const withMd =
		normalized && !/\.(md|mdx|markdown)$/i.test(normalized)
			? `${normalized}.md`
			: null;
	// The current paper's NOTES path is known even during index startup.
	const isOwnNotes =
		/^papers\/.+\/NOTES\.md$/i.test(source) &&
		(!raw ||
			normalized === source ||
			withMd === source ||
			(!qualified && /^NOTES(?:\.md)?$/i.test(raw)));
	let path: string | null | undefined;
	if (isOwnNotes || !raw) {
		path = isOwnNotes ? source : files.find((file) => file === source);
	} else if (qualified) {
		// A scoped target must never borrow NOTES from another directory.
		path =
			files.find((file) => normalizeRelPath(file) === normalized) ??
			files.find((file) => normalizeRelPath(file) === withMd);
	} else {
		path = resolveWikiTarget(raw, files);
	}
	if (!path) return null;
	return {
		link: {
			occurrence: {
				source,
				targetRaw: sugar.target,
				syntax: "wikilink",
				embed: true,
				fragment: { kind: "annotation", id: sugar.id },
				sourceRange: { start: 0, end: 0 },
				line: 1,
			},
			status: "resolved",
			targetPath: path,
		},
		contentKind: "annotation",
	};
}

function loadEmbedState(
	key: string,
	vaultPath: string,
	sourcePath: string,
	target: string,
	vaultFiles: string[] = [],
): Promise<EmbedLoadState> {
	return embedCache.load(key, () =>
		readWikiEmbed(vaultPath, sourcePath, target)
			.then((response) => {
				if (response.link.status === "missing") {
					const recovered = recoverAnnotationEmbed(
						target,
						vaultFiles,
						vaultPath,
						sourcePath,
					);
					if (recovered) return stateFromResponse(recovered);
				}
				return stateFromResponse(response);
			})
			.catch(
				(error): EmbedLoadState => ({
					kind: "error",
					detail: errorText(error),
				}),
			),
	);
}

type EmbedChromeKind =
	| "markdown"
	| "image"
	| "pdf"
	/** Text highlight / note on PDF. */
	| "annotation-highlight"
	/** Visual crop / region mark. */
	| "annotation-visual"
	/** Annotation token known, subtype not loaded yet. */
	| "annotation"
	| "status";

function embedChromeKind(
	state: EmbedLoadState,
	heading: string | null | undefined,
	annotationKind: AnnotationRefKind | null,
): EmbedChromeKind {
	// Prefer resolved subtype once the body has loaded the mark.
	if (annotationKind === "visual" || annotationKind === "agent-trace")
		return "annotation-visual";
	if (annotationKind === "highlight") return "annotation-highlight";

	if (state.kind === "ready") {
		const kind = state.response.contentKind;
		if (kind === "markdown" || kind === "image" || kind === "pdf") {
			return kind;
		}
		if (kind === "annotation") {
			// Subtype pending → highlighter (划词), not magnifier (视觉).
			return "annotation-highlight";
		}
	}
	// Token `…@id` is known from the heading field before Host resolves.
	if (heading?.startsWith("@")) return "annotation-highlight";
	return "status";
}

function EmbedTypeIcon({ kind }: { kind: EmbedChromeKind }) {
	const className = "size-3.5 shrink-0 text-muted-foreground";
	switch (kind) {
		case "annotation-visual":
			return <ScanSearch className={className} aria-hidden />;
		case "annotation-highlight":
		case "annotation":
			// 划词高亮 / 文字批注 — not the visual magnifier.
			return <Highlighter className={className} aria-hidden />;
		case "image":
			return <ImageIcon className={className} aria-hidden />;
		case "pdf":
			return <FileType2 className={className} aria-hidden />;
		case "markdown":
			return <FileText className={className} aria-hidden />;
		default:
			return <TextQuote className={className} aria-hidden />;
	}
}

export function WikiEmbedElement({
	editing,
	...props
}: PlateElementProps & { editing: boolean }) {
	const { t } = useTranslation("editor");
	const wikiEmbedFontSize = useSettings((s) => s.wikiEmbedFontSize);
	const uiScale = useUiScale();
	const element = props.element as unknown as WikiSlateNode;
	const wikiNav = useWikiNav();
	const markdownDoc = useMarkdownDoc();
	const exportMode = useMarkdownExportMode();
	const ancestry = useWikiEmbedAncestry();
	const EmbeddedMarkdownProjection = useWikiEmbedProjection();
	const expandEmbeds = exportMode?.expandEmbeds === true;
	const hideChromeActions = exportMode?.hideChromeActions === true;
	// Embed bodies deserialize another whole document; only do that once the
	// embed is near the viewport (export always renders every embed).
	const bodyRef = useRef<HTMLSpanElement | null>(null);
	const bodyInView = useInView(bodyRef, { enabled: !exportMode });

	const target = element.value ?? "";
	const targetWithFragment = element.heading
		? element.heading.startsWith("@")
			? target
				? `${target}${element.heading}`
				: element.heading
			: target
				? `${target}#${element.heading}`
				: `#${element.heading}`
		: target;
	const [targetRevision, setTargetRevision] = useState(0);
	const [pdfLocateRequest, setPdfLocateRequest] = useState(0);
	/**
	 * highlight vs agent-trace for the header icon. Keyed by embed token so a
	 * subtype from a previous link never sticks after the token changes
	 * (avoids a reset-only useEffect that trips exhaustive-deps lint).
	 */
	const [annotationMeta, setAnnotationMeta] = useState<{
		token: string;
		kind: AnnotationRefKind;
	} | null>(null);
	const annotationKind =
		annotationMeta?.token === targetWithFragment ? annotationMeta.kind : null;
	const onAnnotationKind = useCallback(
		(kind: AnnotationRefKind) => {
			setAnnotationMeta({ token: targetWithFragment, kind });
		},
		[targetWithFragment],
	);
	const requestKey = embedRequestKey(
		wikiNav?.vaultPath,
		markdownDoc.filePath,
		targetWithFragment,
		targetRevision,
	);
	const [load, setLoad] = useState<CachedEmbedLoad>(() => ({
		requestKey,
		state: requestKey
			? (embedCache.get(requestKey) ?? { kind: "loading" })
			: {
					kind: "error",
				},
	}));
	const fallbackState =
		load.requestKey === requestKey || !requestKey
			? undefined
			: embedCache.get(requestKey);
	const state =
		load.requestKey === requestKey
			? load.state
			: requestKey
				? (fallbackState ?? { kind: "loading" })
				: { kind: "error" as const };

	useEffect(() => {
		if (!bodyInView) return;
		const vaultPath = wikiNav?.vaultPath;
		const sourcePath = markdownDoc.filePath;
		if (!vaultPath || !sourcePath || !requestKey) {
			setLoad({ requestKey: null, state: { kind: "error" } });
			return;
		}

		const cached = embedCache.get(requestKey);
		if (cached) {
			setLoad((previous) =>
				previous.requestKey === requestKey && previous.state === cached
					? previous
					: { requestKey, state: cached },
			);
			return;
		}

		let cancelled = false;
		// Stale-while-revalidate only when the embed identity is unchanged and
		// only the revision suffix advanced (target file / marks reloaded).
		// Switching to a different ![[target]] still shows loading.
		const identity = embedIdentityKey(
			vaultPath,
			sourcePath,
			targetWithFragment,
		);
		setLoad((previous) => {
			if (previous.requestKey === requestKey) return previous;
			const previousIdentity =
				previous.requestKey && previous.requestKey.length > 2
					? (() => {
							try {
								const parsed = JSON.parse(previous.requestKey) as unknown[];
								if (!Array.isArray(parsed) || parsed.length < 3) return null;
								return JSON.stringify(parsed.slice(0, 3));
							} catch {
								return null;
							}
						})()
					: null;
			const keepProjection =
				identity &&
				previousIdentity === identity &&
				previous.state.kind === "ready";
			return {
				requestKey,
				state: keepProjection ? previous.state : { kind: "loading" },
			};
		});
		void loadEmbedState(
			requestKey,
			vaultPath,
			sourcePath,
			targetWithFragment,
			wikiNav?.mdFiles ?? [],
		).then((nextState) => {
			if (!cancelled) setLoad({ requestKey, state: nextState });
		});
		return () => {
			cancelled = true;
		};
	}, [
		bodyInView,
		markdownDoc.filePath,
		requestKey,
		targetWithFragment,
		wikiNav?.mdFiles,
		wikiNav?.vaultPath,
	]);

	const resolvedLink = "response" in state ? state.response?.link : undefined;
	const navigate = useCallback(() => {
		if (resolvedLink?.status !== "resolved" || !resolvedLink.targetPath) {
			return;
		}
		wikiNav?.onWikiNavigate(navFromResolvedLink(resolvedLink));
	}, [resolvedLink, wikiNav]);

	// The top-level document is already rendered. Seed its whole-document
	// key so both A → A and A → B → A stop at the first repeated projection.
	const markdownAncestry = useMemo(
		() =>
			ancestry.length || !wikiNav?.vaultPath || !markdownDoc.filePath
				? ancestry
				: [toVaultRelative(wikiNav.vaultPath, markdownDoc.filePath)],
		[ancestry, markdownDoc.filePath, wikiNav?.vaultPath],
	);
	const presentation = useMemo(() => {
		// Attachment/annotation bodies are leaves, not Markdown projections.
		if (state.kind !== "ready" || state.response.contentKind !== "markdown") {
			return state;
		}
		const boundary = wikiEmbedBoundary(
			markdownAncestry,
			state.key,
			MAX_WIKI_EMBED_DEPTH + 1, // Don't charge the root document for an embed.
		);
		return boundary === "ready" ? state : { kind: boundary };
	}, [markdownAncestry, state]);

	const imageSizeAlias =
		state.kind === "ready" &&
		state.response.contentKind === "image" &&
		/^([1-9]\d*)(?:x([1-9]\d*))?$/i.test(element.alias?.trim() ?? "");
	const sourceLabel =
		(imageSizeAlias ? "" : element.alias) ||
		targetWithFragment ||
		resolvedLink?.targetPath ||
		"";
	const absoluteTarget =
		state.kind === "ready" &&
		wikiNav?.vaultPath &&
		state.response.link.targetPath
			? joinVaultPath(wikiNav.vaultPath, state.response.link.targetPath)
			: "";

	const isAnnotationEmbed =
		state.kind === "ready" && state.response.contentKind === "annotation";
	const chromeKind = embedChromeKind(state, element.heading, annotationKind);

	// Markdown/image/PDF embeds refresh when their resolved target file changes.
	// Annotation bodies live under paper marks/, not NOTES.md — subscribing to
	// absoluteTarget (often the hosting NOTES) made every autosave flash cards.
	// Mark-path refresh is owned by WikiAnnotationEmbed itself.
	useEffect(() => {
		if (!absoluteTarget || isAnnotationEmbed) return;
		return subscribeWikiEmbedTarget(absoluteTarget, () => {
			setTargetRevision((revision) => revision + 1);
		});
	}, [absoluteTarget, isAnnotationEmbed]);

	return (
		<PlateElement
			{...props}
			as="span"
			className={cn(
				// Layout (inline vs full-width block, and the blank line Slate's
				// placeholder leaves would otherwise open) lives in index.css
				// under `.agentero-wiki-embed`.
				"agentero-wiki-embed relative max-w-full align-top",
				editing && "inline text-foreground",
			)}
			attributes={{
				...props.attributes,
				"data-wiki-embed": presentation.kind,
				"data-wiki-source": editing ? "embed" : undefined,
			}}
		>
			<span
				ref={bodyRef}
				contentEditable={false}
				className={cn(
					"group/embed block rounded-md border border-border bg-muted/20 shadow-raised",
					expandEmbeds
						? "max-h-none overflow-visible"
						: "max-h-96 overflow-auto",
					presentation.kind !== "ready" && "border-dashed",
					editing && "hidden",
				)}
				style={
					{
						"--wiki-embed-font-size": `${wikiEmbedFontSize * uiScale}px`,
					} as CSSProperties
				}
			>
				{/* Shared chrome: type icon + title · open source on the right */}
				<span
					className={cn(
						"z-10 flex items-center gap-2 border-border border-b bg-background/95 px-3 py-1.5 backdrop-blur",
						expandEmbeds ? "relative" : "sticky top-0",
					)}
				>
					<EmbedTypeIcon kind={chromeKind} />
					<span className="min-w-0 flex-1 truncate font-medium text-foreground/90 text-xs">
						{sourceLabel || t("embed.untitled")}
					</span>
					{!hideChromeActions &&
					presentation.kind === "ready" &&
					presentation.response.contentKind === "pdf" &&
					presentation.response.link.occurrence.fragment?.kind === "heading" ? (
						<button
							type="button"
							className={EMBED_HEADER_ACTION_CLASS}
							aria-label={t("embed.locateTarget")}
							title={t("embed.locateTarget")}
							onClick={(event) => {
								event.preventDefault();
								event.stopPropagation();
								setPdfLocateRequest((request) => request + 1);
							}}
						>
							<LocateFixed className="size-3.5" aria-hidden />
						</button>
					) : null}
					{!hideChromeActions && resolvedLink?.status === "resolved" ? (
						<button
							type="button"
							className={EMBED_HEADER_ACTION_CLASS}
							aria-label={t("embed.openSource", { target: sourceLabel })}
							title={t("embed.openSource", { target: sourceLabel })}
							onClick={(event) => {
								event.preventDefault();
								event.stopPropagation();
								navigate();
							}}
						>
							<ExternalLink className="size-3.5" aria-hidden />
						</button>
					) : null}
				</span>

				{presentation.kind === "loading" ? (
					<EmbedStatus message={t("embed.loading")} />
				) : presentation.kind === "ready" ? (
					bodyInView ? (
						<Suspense fallback={<EmbedStatus message={t("embed.loading")} />}>
							{presentation.response.contentKind === "markdown" &&
							EmbeddedMarkdownProjection ? (
								<WikiEmbedAncestryProvider
									ancestry={[...markdownAncestry, presentation.key]}
								>
									<EmbeddedMarkdownProjection
										key={`${presentation.key}:${targetRevision}`}
										markdown={presentation.response.content ?? ""}
										filePath={absoluteTarget}
									/>
								</WikiEmbedAncestryProvider>
							) : presentation.response.contentKind === "image" ||
								presentation.response.contentKind === "pdf" ? (
								<WikiAttachmentEmbed
									kind={presentation.response.contentKind}
									absoluteTarget={absoluteTarget}
									targetPath={presentation.response.link.targetPath ?? target}
									revision={targetRevision}
									imageSize={element.alias}
									vaultPath={wikiNav?.vaultPath}
									fragment={presentation.response.link.occurrence.fragment}
									locateRequest={pdfLocateRequest}
								/>
							) : presentation.response.contentKind === "annotation" &&
								wikiNav?.vaultPath &&
								presentation.response.link.targetPath &&
								presentation.response.link.occurrence.fragment?.kind ===
									"annotation" ? (
								// Body-only: title/icon + jump live in the shared header above
								// (body is not click-to-open, same as markdown embeds).
								<WikiAnnotationEmbed
									vaultPath={wikiNav.vaultPath}
									targetPath={presentation.response.link.targetPath}
									annotationId={
										presentation.response.link.occurrence.fragment.id
									}
									onResolvedKind={onAnnotationKind}
								/>
							) : (
								<EmbedStatus message={t("embed.unsupported")} />
							)}
						</Suspense>
					) : (
						<EmbedStatus message={t("embed.loading")} />
					)
				) : (
					<EmbedStatus
						message={t(
							presentation.kind === "invalidFragment"
								? "embed.invalidFragment"
								: `embed.${presentation.kind}`,
						)}
					/>
				)}
			</span>
			<span
				aria-hidden={editing ? undefined : true}
				className={
					editing
						? undefined
						: "pointer-events-none absolute size-px overflow-hidden opacity-0"
				}
			>
				{props.children}
			</span>
		</PlateElement>
	);
}
