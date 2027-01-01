/**
 * CJK-friendly Diff viewer for the left preview pane of `SidebarFilesPanel`.
 *
 * Supports two modes for Markdown files (and Source mode for all text files):
 * - **Preview (预览)**: reuses Agentero's `MarkdownSurface` (`Streamdown`) so
 *   headings, lists, GFM tables, code blocks, KaTeX math, links, and `<mark>`
 *   render natively, layered with two-tier diff highlights (`<ins>` / `<del>`
 *   via sanitized `allowedTags`) and collapsed hover/click removal chips.
 * - **Source (源码)**: VS Code-style Unified source diff with a single neutral
 *   line-number gutter, block-only tint to the right of the gutter, stronger
 *   nested inline highlights, collapsible context, and per-hunk Accept/Revert.
 */

import {
	Check,
	ChevronDown,
	ChevronsUpDown,
	ChevronUp,
	Code2,
	Eye,
	LoaderCircle,
	Undo2,
} from "lucide-react";
import {
	type ComponentProps,
	isValidElement,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { AllowedTags, ExtraProps } from "streamdown";
import { MarkdownSurface } from "@/components/agent/rendering/markdown-surface";
import { DiffStatCounts } from "@/components/shell/diff-stat-counts";
import {
	SidebarSourceDiffEditor,
	type SourceDiffEditorHandle,
} from "@/components/shell/sidebar-source-diff-editor";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { countWords } from "@/lib/markdown/stats";
import { notifyError } from "@/lib/platform/notify";
import {
	type ReviewChangeStatus,
	type ReviewFileDiff,
	vaultReviewGetDiff,
} from "@/lib/review/api";
import {
	applyHunkAccept,
	applyHunkRevert,
	buildModifiedBlockMarkdown,
	computeProseDiff,
	computeTextChangeStats,
	computeUnifiedDiff,
	type DiffChangeGroup,
	type DiffLine,
	type InlineSegment,
	type ProseDiffBlock,
} from "@/lib/review/cjk-diff";
import {
	computeActiveChangeIndex,
	computeOffViewportChangeTargets,
	computeScrollTopForTarget,
	type DiffJumpTargets,
} from "@/lib/review/diff-navigation";
import {
	acceptReviewFile,
	acceptReviewHunk,
	refreshVaultReview,
} from "@/lib/review/store";
import { DIFF_STAT_CLASS, DIFF_TONES } from "@/lib/ui/diff-tokens";
import { writeVaultFile } from "@/lib/vault";
import { joinVaultPath } from "@/lib/vault/path";
import {
	revertReviewFile,
	revertReviewHunk,
} from "@/lib/workspace/actions/review-revert";
import { applyDiskChange } from "@/lib/workspace/persistence";

type DiffDisplayMode = "prose" | "unified";

function isMarkdownRelPath(relPath: string): boolean {
	return /\.(md|mdx|markdown)$/i.test(relPath);
}

function statusLetter(status: ReviewChangeStatus): "M" | "A" | "D" {
	if (status === "added") return "A";
	if (status === "deleted") return "D";
	return "M";
}

function statusBadgeTone(status: ReviewChangeStatus): string {
	if (status === "added") return DIFF_TONES.insert.badge;
	if (status === "deleted") return DIFF_TONES.delete.badge;
	return DIFF_TONES.modified.badge;
}

function extractNodeText(node: ReactNode): string {
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(extractNodeText).join("");
	if (isValidElement<{ children?: ReactNode }>(node)) {
		return extractNodeText(node.props.children);
	}
	return "";
}

/** Compact collapsed chip for deleted text in Preview mode; reveals original on click/hover. */
function DeletedSnippetChip({
	text,
	children,
}: {
	text: string;
	children?: ReactNode;
}) {
	const { t } = useTranslation("app");
	const [open, setOpen] = useState(false);
	const charCount =
		countWords(text) || text.replace(/\s+/g, "").length || text.length;

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<button
					type="button"
					onMouseEnter={() => setOpen(true)}
					onMouseLeave={() => setOpen(false)}
					className={cn(
						"mx-0.5 inline-flex items-center rounded bg-destructive-surface px-1 py-0 align-baseline text-caption text-destructive-ink transition-colors hover:bg-destructive/20",
						DIFF_STAT_CLASS,
					)}
					aria-label={t("reviewDiff.deletedSnippet", { count: charCount })}
				>
					{`\u2212${charCount}`}
				</button>
			</PopoverTrigger>
			<PopoverContent
				side="top"
				align="start"
				sideOffset={4}
				onMouseEnter={() => setOpen(true)}
				onMouseLeave={() => setOpen(false)}
				className="max-w-sm border-destructive-border p-2.5 text-xs"
			>
				<p className="mb-1 font-medium text-caption text-destructive-ink">
					{t("reviewDiff.originalRemoved")}
				</p>
				<div className="wrap-break-word whitespace-pre-wrap text-foreground/90 leading-relaxed line-through decoration-destructive/60">
					{children ?? text}
				</div>
			</PopoverContent>
		</Popover>
	);
}

/**
 * Strict sanitized allowlist extension for Preview diff inline `<ins>` / `<del>` tags.
 * `dataDiff` (HAST property name for `data-diff`) distinguishes injected diff spans
 * from native GFM `~~strikethrough~~` `<del>` elements.
 */
const DIFF_PREVIEW_ALLOWED_TAGS: AllowedTags = {
	ins: ["dataDiff"],
	del: ["dataDiff"],
};

type DiffTagProps<T extends "ins" | "del"> = ComponentProps<T> &
	ExtraProps & { "data-diff"?: string };

function DiffInsRenderer({
	node: _node,
	"data-diff": isDiff,
	className,
	children,
	...props
}: DiffTagProps<"ins">) {
	if (!isDiff) {
		return (
			<ins {...props} className={className}>
				{children}
			</ins>
		);
	}
	return (
		<ins
			{...props}
			className={cn(
				DIFF_TONES.insert.inline,
				"underline decoration-emerald-500/60 decoration-1 underline-offset-4",
				className,
			)}
		>
			{children}
		</ins>
	);
}

function DiffDelRenderer({
	node: _node,
	"data-diff": isDiff,
	children,
	...props
}: DiffTagProps<"del">) {
	if (!isDiff) {
		return <del {...props}>{children}</del>;
	}
	const text = extractNodeText(children);
	if (!text) return null;
	return <DeletedSnippetChip text={text}>{children}</DeletedSnippetChip>;
}

const DIFF_PREVIEW_COMPONENTS = {
	ins: DiffInsRenderer,
	del: DiffDelRenderer,
};

const PREVIEW_SURFACE_CLASS =
	"text-sm leading-7 [&_h1]:text-lg [&_h2]:text-base [&_h3]:text-base";

function keyedSegments(
	prefix: string,
	segments: readonly InlineSegment[],
): Array<{ key: string; seg: InlineSegment }> {
	let offset = 0;
	return segments.map((seg) => {
		const key = `${prefix}:${seg.kind}:${offset}:${seg.text.length}`;
		offset += seg.text.length;
		return { key, seg };
	});
}

function diffLineKey(prefix: string, line: DiffLine): string {
	return `${prefix}:${line.kind}:${line.oldLineNo ?? "x"}:${line.newLineNo ?? "x"}`;
}

function PreviewDiffBlock({
	block,
	changeIndex,
	highlighted = false,
}: {
	block: ProseDiffBlock;
	changeIndex?: number;
	highlighted?: boolean;
}) {
	const highlightRing = highlighted
		? "ring-2 ring-primary/35 transition-shadow"
		: "transition-shadow";

	if (block.kind === "unchanged") {
		return (
			<div className="px-3 py-0.5 text-foreground/85">
				<MarkdownSurface className={PREVIEW_SURFACE_CLASS}>
					{block.rawAfterMarkdown}
				</MarkdownSurface>
			</div>
		);
	}

	if (block.kind === "added") {
		return (
			<div
				data-diff-change-index={changeIndex}
				className={cn(
					"rounded-md px-3 py-1.5",
					DIFF_TONES.insert.block,
					highlightRing,
				)}
			>
				<MarkdownSurface className={PREVIEW_SURFACE_CLASS}>
					{block.rawAfterMarkdown}
				</MarkdownSurface>
			</div>
		);
	}

	if (block.kind === "deleted") {
		return (
			<div
				data-diff-change-index={changeIndex}
				className={cn(
					"rounded-md px-3 py-1.5 text-muted-foreground opacity-90",
					DIFF_TONES.delete.block,
					highlightRing,
				)}
			>
				<MarkdownSurface
					className={cn(
						PREVIEW_SURFACE_CLASS,
						"line-through decoration-red-500/60",
					)}
				>
					{block.rawBeforeMarkdown}
				</MarkdownSurface>
			</div>
		);
	}

	const inlineDiffMarkdown = buildModifiedBlockMarkdown(block);
	if (inlineDiffMarkdown !== null) {
		return (
			<div
				data-diff-change-index={changeIndex}
				className={cn("rounded-md bg-muted/25 px-3 py-1.5", highlightRing)}
			>
				<MarkdownSurface
					className={PREVIEW_SURFACE_CLASS}
					allowedTags={DIFF_PREVIEW_ALLOWED_TAGS}
					components={DIFF_PREVIEW_COMPONENTS}
				>
					{inlineDiffMarkdown}
				</MarkdownSurface>
			</div>
		);
	}

	// Modified fenced code blocks, tables, or inline code/math edits: render
	// stacked before/after native MarkdownSurface blocks with clear red/green tint.
	return (
		<div
			data-diff-change-index={changeIndex}
			className={cn("flex flex-col gap-1.5 rounded-md", highlightRing)}
		>
			<div
				className={cn(
					"rounded-md px-3 py-1.5 opacity-90",
					DIFF_TONES.delete.block,
				)}
			>
				<MarkdownSurface className={PREVIEW_SURFACE_CLASS}>
					{block.rawBeforeMarkdown}
				</MarkdownSurface>
			</div>
			<div className={cn("rounded-md px-3 py-1.5", DIFF_TONES.insert.block)}>
				<MarkdownSurface className={PREVIEW_SURFACE_CLASS}>
					{block.rawAfterMarkdown}
				</MarkdownSurface>
			</div>
		</div>
	);
}

function UnifiedLineRow({ line }: { line: DiffLine }) {
	const prefix =
		line.kind === "insert" ? "+" : line.kind === "delete" ? "-" : " ";
	// Single line-number column (VS Code style): new line number for context/added,
	// old line number for removed lines. Kept neutral (never tinted by diff tone).
	const lineNumber = line.kind === "delete" ? line.oldLineNo : line.newLineNo;

	const renderSegments = (segments: InlineSegment[]) =>
		keyedSegments(diffLineKey("ln", line), segments).map(({ key, seg }) => (
			<span
				key={key}
				className={cn(
					seg.kind === "insert" && DIFF_TONES.insert.inline,
					seg.kind === "delete" && DIFF_TONES.delete.inline,
				)}
			>
				{seg.text}
			</span>
		));

	return (
		<div className="grid grid-cols-[3rem_minmax(0,1fr)] font-mono text-xs leading-6">
			<span className="select-none bg-background pr-2.5 text-right text-caption text-muted-foreground/55 tabular-nums">
				{lineNumber ?? ""}
			</span>
			<div
				className={cn(
					"grid min-h-6 grid-cols-[1.25rem_minmax(0,1fr)]",
					line.kind === "insert" && DIFF_TONES.insert.block,
					line.kind === "delete" && DIFF_TONES.delete.block,
				)}
			>
				<span
					className={cn(
						"select-none text-center font-medium",
						line.kind === "insert" && DIFF_TONES.insert.sign,
						line.kind === "delete" && DIFF_TONES.delete.sign,
						line.kind === "context" && "text-muted-foreground/35",
					)}
				>
					{prefix}
				</span>
				<span
					className={cn(
						"wrap-break-word whitespace-pre-wrap pr-3",
						line.kind === "delete"
							? "text-foreground/85"
							: "text-foreground/95",
					)}
				>
					{line.segments ? renderSegments(line.segments) : line.text}
				</span>
			</div>
		</div>
	);
}

export function SidebarDiffView({
	vaultPath,
	relPath,
	beforeSnapshotId = null,
	afterSnapshotId = null,
	confirmed = false,
	revision,
	onAccepted,
	onReverted,
}: {
	vaultPath: string;
	relPath: string;
	beforeSnapshotId?: string | null;
	afterSnapshotId?: string | null;
	confirmed?: boolean;
	revision: number;
	onAccepted?: (status: ReviewChangeStatus) => void;
	onReverted?: (status: ReviewChangeStatus) => void;
}) {
	const { t } = useTranslation("app");
	const isMd = isMarkdownRelPath(relPath);
	const pinned = Boolean(beforeSnapshotId && afterSnapshotId);
	const [mode, setMode] = useState<DiffDisplayMode>("unified");
	const [expandedCollapsed, setExpandedCollapsed] = useState<
		Record<string, boolean>
	>({});
	const [diff, setDiff] = useState<ReviewFileDiff | null>(null);
	const [draftBeforeText, setDraftBeforeText] = useState<string | null>(null);
	const [draftAfterText, setDraftAfterText] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [jumpTargets, setJumpTargets] = useState<DiffJumpTargets>({
		prevIndex: null,
		nextIndex: null,
	});
	const [activeChangeIndex, setActiveChangeIndex] = useState<number>(0);
	const [highlightedChangeIndex, setHighlightedChangeIndex] = useState<
		number | null
	>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const contentRef = useRef<HTMLDivElement | null>(null);
	const sourceEditorRef = useRef<SourceDiffEditorHandle | null>(null);
	const highlightTimerRef = useRef<number | null>(null);
	const pendingJumpRef = useRef<{ index: number; expiresAt: number } | null>(
		null,
	);
	const saveTimerRef = useRef<number | null>(null);
	const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
	const dirtyDraftRef = useRef<string | null>(null);
	const lastDiskTextRef = useRef<string | null>(null);
	const baselineSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
	const pendingBaselineRef = useRef<string | null>(null);
	const lastPersistedBaselineRef = useRef<string | null>(null);
	const targetPathRef = useRef({ vaultPath, relPath });
	targetPathRef.current = { vaultPath, relPath };

	const persistTextWithoutAdvancingBaseline = useCallback(
		(nextText: string): Promise<void> => {
			const { vaultPath: vp, relPath: rp } = targetPathRef.current;
			const absPath = joinVaultPath(vp, rp);
			const job = saveQueueRef.current
				.catch(() => {})
				.then(async () => {
					if (lastDiskTextRef.current === nextText) return;
					await writeVaultFile(absPath, nextText);
					lastDiskTextRef.current = nextText;
					if (dirtyDraftRef.current === nextText) {
						dirtyDraftRef.current = null;
					}
					await applyDiskChange(absPath);
					await refreshVaultReview(vp);
				})
				.catch((err: unknown) => {
					notifyError(errorText(err));
				});
			saveQueueRef.current = job;
			return job;
		},
		[],
	);

	const flushPendingSave = useCallback(async () => {
		if (saveTimerRef.current !== null) {
			window.clearTimeout(saveTimerRef.current);
			saveTimerRef.current = null;
		}
		const pendingText = dirtyDraftRef.current;
		if (pendingText !== null && pendingText !== lastDiskTextRef.current) {
			await persistTextWithoutAdvancingBaseline(pendingText);
		} else {
			await saveQueueRef.current;
		}
	}, [persistTextWithoutAdvancingBaseline]);

	const persistBaselineChange = useCallback(
		(nextBaseline: string): Promise<void> => {
			const { vaultPath: vp, relPath: rp } = targetPathRef.current;
			const job = baselineSaveQueueRef.current
				.catch(() => {})
				.then(async () => {
					await flushPendingSave();
					if (lastPersistedBaselineRef.current === nextBaseline) return;
					const ok = await acceptReviewHunk(vp, rp, nextBaseline);
					if (ok) {
						lastPersistedBaselineRef.current = nextBaseline;
						if (pendingBaselineRef.current === nextBaseline) {
							pendingBaselineRef.current = null;
						}
					}
				})
				.catch((err: unknown) => {
					notifyError(errorText(err));
				});
			baselineSaveQueueRef.current = job;
			return job;
		},
		[flushPendingSave],
	);

	// Reset to Source diff mode whenever switching to another file.
	useEffect(() => {
		if (!relPath) return;
		setMode("unified");
		setExpandedCollapsed({});
		setHighlightedChangeIndex(null);
		setDraftBeforeText(null);
		setDraftAfterText(null);
		dirtyDraftRef.current = null;
		lastDiskTextRef.current = null;
		pendingBaselineRef.current = null;
		lastPersistedBaselineRef.current = null;
		pendingJumpRef.current = null;
	}, [relPath]);

	useEffect(() => {
		return () => {
			if (highlightTimerRef.current !== null) {
				window.clearTimeout(highlightTimerRef.current);
			}
			if (saveTimerRef.current !== null) {
				window.clearTimeout(saveTimerRef.current);
				saveTimerRef.current = null;
			}
			const pendingText = dirtyDraftRef.current;
			if (pendingText !== null && pendingText !== lastDiskTextRef.current) {
				void persistTextWithoutAdvancingBaseline(pendingText);
			}
		};
	}, [persistTextWithoutAdvancingBaseline]);

	const loadDiff = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const loaded = await vaultReviewGetDiff(vaultPath, relPath, {
				beforeSnapshotId,
				afterSnapshotId,
			});
			setDiff(loaded);
			lastDiskTextRef.current = loaded?.afterText ?? null;
			lastPersistedBaselineRef.current = loaded?.beforeText ?? null;
			// Do not clobber active unsaved edits while a debounced save is pending.
			if (!loaded || dirtyDraftRef.current === null) {
				setDraftAfterText(null);
			} else if (dirtyDraftRef.current === loaded.afterText) {
				dirtyDraftRef.current = null;
				setDraftAfterText(null);
			}
			if (!loaded || pendingBaselineRef.current === null) {
				setDraftBeforeText(null);
			} else if (pendingBaselineRef.current === loaded.beforeText) {
				pendingBaselineRef.current = null;
				setDraftBeforeText(null);
			}
		} catch (err) {
			setError(errorText(err));
		} finally {
			setLoading(false);
		}
	}, [vaultPath, relPath, beforeSnapshotId, afterSnapshotId]);

	// Re-fetch when file, snapshots, or review revision changes.
	useEffect(() => {
		void revision;
		void loadDiff();
	}, [loadDiff, revision]);

	const effectiveBeforeText = draftBeforeText ?? diff?.beforeText ?? "";
	const effectiveAfterText = draftAfterText ?? diff?.afterText ?? "";
	const isEditableSource = Boolean(
		diff && !pinned && diff.status !== "deleted",
	);
	const showEditableSource = mode === "unified" && isEditableSource;

	const unified = useMemo(
		() =>
			diff
				? computeUnifiedDiff(effectiveBeforeText, effectiveAfterText, 3)
				: null,
		[diff, effectiveBeforeText, effectiveAfterText],
	);
	const prose = useMemo(
		() =>
			diff && isMd
				? computeProseDiff(effectiveBeforeText, effectiveAfterText)
				: null,
		[diff, effectiveBeforeText, effectiveAfterText, isMd],
	);

	const liveStats = useMemo(() => {
		if (!diff) return { addedWords: 0, removedWords: 0 };
		if (
			effectiveBeforeText !== diff.beforeText ||
			effectiveAfterText !== diff.afterText
		) {
			return computeTextChangeStats(effectiveBeforeText, effectiveAfterText);
		}
		return {
			addedWords: diff.addedWords,
			removedWords: diff.removedWords,
		};
	}, [diff, effectiveBeforeText, effectiveAfterText]);

	const changeTargetCount = unified?.hasChanges
		? mode === "prose" && prose
			? prose.changedCount
			: unified.changes.length
		: 0;
	const hasJumpableChanges = changeTargetCount > 0;

	const recomputeJumpTargets = useCallback(() => {
		if (!hasJumpableChanges) {
			setJumpTargets((prev) =>
				prev.prevIndex === null && prev.nextIndex === null
					? prev
					: { prevIndex: null, nextIndex: null },
			);
			return;
		}

		let containerBounds: { top: number; bottom: number };
		let targetRects: Array<{ top: number; bottom: number }>;

		if (showEditableSource) {
			const measured = sourceEditorRef.current?.measureChangeNavigation();
			if (!measured) return;
			containerBounds = measured.container;
			targetRects = measured.targets;
		} else {
			const scrollEl = scrollRef.current;
			if (!scrollEl) return;
			const containerRect = scrollEl.getBoundingClientRect();
			containerBounds = {
				top: containerRect.top,
				bottom: containerRect.bottom,
			};
			const targetNodes = scrollEl.querySelectorAll<HTMLElement>(
				"[data-diff-change-index]",
			);
			targetRects = Array.from(targetNodes, (node) => {
				const rect = node.getBoundingClientRect();
				return { top: rect.top, bottom: rect.bottom };
			});
		}

		const next = computeOffViewportChangeTargets(containerBounds, targetRects);
		setJumpTargets((prev) =>
			prev.prevIndex === next.prevIndex && prev.nextIndex === next.nextIndex
				? prev
				: next,
		);

		const computedActive = computeActiveChangeIndex(
			containerBounds,
			targetRects,
		);
		if (computedActive !== null) {
			const pending = pendingJumpRef.current;
			if (pending) {
				if (
					computedActive === pending.index ||
					Date.now() >= pending.expiresAt
				) {
					pendingJumpRef.current = null;
					setActiveChangeIndex(computedActive);
				}
			} else {
				setActiveChangeIndex(computedActive);
			}
		}
	}, [hasJumpableChanges, showEditableSource]);

	useEffect(() => {
		void relPath;
		void mode;
		void expandedCollapsed;
		void diff;
		void effectiveAfterText;

		pendingJumpRef.current = null;

		if (!hasJumpableChanges) {
			setJumpTargets((prev) =>
				prev.prevIndex === null && prev.nextIndex === null
					? prev
					: { prevIndex: null, nextIndex: null },
			);
			return;
		}

		if (showEditableSource) {
			const raf = window.requestAnimationFrame(() => {
				recomputeJumpTargets();
			});
			return () => window.cancelAnimationFrame(raf);
		}

		const scrollEl = scrollRef.current;
		if (!scrollEl) return;

		let rafId: number | null = null;
		const scheduleRecompute = () => {
			if (rafId !== null) return;
			rafId = window.requestAnimationFrame(() => {
				rafId = null;
				recomputeJumpTargets();
			});
		};
		const clearPendingJump = () => {
			pendingJumpRef.current = null;
		};

		scheduleRecompute();
		scrollEl.addEventListener("scroll", scheduleRecompute, { passive: true });
		scrollEl.addEventListener("wheel", clearPendingJump, { passive: true });
		scrollEl.addEventListener("touchstart", clearPendingJump, {
			passive: true,
		});

		let observer: ResizeObserver | null = null;
		if (typeof ResizeObserver !== "undefined") {
			observer = new ResizeObserver(scheduleRecompute);
			observer.observe(scrollEl);
			if (contentRef.current) {
				observer.observe(contentRef.current);
			}
		}

		return () => {
			scrollEl.removeEventListener("scroll", scheduleRecompute);
			scrollEl.removeEventListener("wheel", clearPendingJump);
			scrollEl.removeEventListener("touchstart", clearPendingJump);
			observer?.disconnect();
			if (rafId !== null) {
				window.cancelAnimationFrame(rafId);
			}
		};
	}, [
		relPath,
		mode,
		expandedCollapsed,
		diff,
		effectiveAfterText,
		hasJumpableChanges,
		showEditableSource,
		recomputeJumpTargets,
	]);

	const jumpToChange = useCallback(
		(direction: "prev" | "next") => {
			const targetIndex =
				direction === "prev" ? jumpTargets.prevIndex : jumpTargets.nextIndex;
			if (targetIndex === null) return;

			const reduceMotion =
				typeof window !== "undefined" &&
				window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
			const behavior: ScrollBehavior = reduceMotion ? "auto" : "smooth";

			if (showEditableSource) {
				pendingJumpRef.current = {
					index: targetIndex,
					expiresAt: Date.now() + (reduceMotion ? 120 : 650),
				};
				setActiveChangeIndex(targetIndex);
				sourceEditorRef.current?.scrollToChange(targetIndex, behavior);
				return;
			}

			const scrollEl = scrollRef.current;
			if (!scrollEl) return;

			const targetEl = scrollEl.querySelector<HTMLElement>(
				`[data-diff-change-index="${targetIndex}"]`,
			);
			if (!targetEl) return;

			const containerRect = scrollEl.getBoundingClientRect();
			const targetRect = targetEl.getBoundingClientRect();
			const nextTop = computeScrollTopForTarget(
				scrollEl.scrollTop,
				{ top: containerRect.top, bottom: containerRect.bottom },
				{ top: targetRect.top, bottom: targetRect.bottom },
			);
			pendingJumpRef.current = {
				index: targetIndex,
				expiresAt: Date.now() + (reduceMotion ? 120 : 650),
			};
			setActiveChangeIndex(targetIndex);
			scrollEl.scrollTo({ top: nextTop, behavior });

			setHighlightedChangeIndex(targetIndex);
			if (highlightTimerRef.current !== null) {
				window.clearTimeout(highlightTimerRef.current);
			}
			highlightTimerRef.current = window.setTimeout(() => {
				highlightTimerRef.current = null;
				setHighlightedChangeIndex(null);
			}, 900);
		},
		[jumpTargets.nextIndex, jumpTargets.prevIndex, showEditableSource],
	);

	const handleSourceEditorChange = useCallback(
		(
			nextText: string,
			_changes: DiffChangeGroup[],
			options?: { immediate?: boolean },
		) => {
			setDraftAfterText(nextText);
			dirtyDraftRef.current = nextText;
			if (saveTimerRef.current !== null) {
				window.clearTimeout(saveTimerRef.current);
				saveTimerRef.current = null;
			}
			if (options?.immediate) {
				if (nextText !== lastDiskTextRef.current) {
					void persistTextWithoutAdvancingBaseline(nextText);
				}
				return;
			}
			saveTimerRef.current = window.setTimeout(() => {
				saveTimerRef.current = null;
				const latest = dirtyDraftRef.current;
				if (latest !== null && latest !== lastDiskTextRef.current) {
					void persistTextWithoutAdvancingBaseline(latest);
				}
			}, 450);
		},
		[persistTextWithoutAdvancingBaseline],
	);

	const handleSourceBaselineChange = useCallback(
		(nextBaseline: string) => {
			setDraftBeforeText(nextBaseline);
			pendingBaselineRef.current = nextBaseline;
			void persistBaselineChange(nextBaseline);
		},
		[persistBaselineChange],
	);

	// A matching turn still offers review actions. Its source stays pinned
	// to the receipt, so editor autosave can never overwrite a later version.
	const isHistoricalSnapshot = pinned && (confirmed || !diff?.isPending);
	const canMutateLive = Boolean(
		!isHistoricalSnapshot &&
			diff &&
			(diff.isPending || effectiveAfterText !== effectiveBeforeText),
	);
	const expected =
		diff && (pinned || (draftBeforeText === null && draftAfterText === null))
			? diff
			: undefined;

	const handleAcceptFile = async () => {
		if (!diff || busy) return;
		setBusy(true);
		try {
			await flushPendingSave();
			await baselineSaveQueueRef.current;
			const ok = await acceptReviewFile(vaultPath, diff.relPath, expected);
			if (ok) onAccepted?.(diff.status);
		} finally {
			setBusy(false);
		}
	};

	const handleRevertFile = async () => {
		if (!diff || busy) return;
		setBusy(true);
		try {
			await flushPendingSave();
			await baselineSaveQueueRef.current;
			const ok = await revertReviewFile(vaultPath, diff.relPath, expected);
			if (ok) onReverted?.(diff.status);
		} finally {
			setBusy(false);
		}
	};

	const handleAcceptHunk = async (hunk: DiffChangeGroup) => {
		if (!diff || busy) return;
		setBusy(true);
		try {
			await flushPendingSave();
			const nextBaseline = applyHunkAccept(
				effectiveBeforeText,
				effectiveAfterText,
				hunk,
			);
			const ok = await acceptReviewHunk(
				vaultPath,
				diff.relPath,
				nextBaseline,
				expected,
			);
			if (ok) await loadDiff();
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	const handleRevertHunk = async (hunk: DiffChangeGroup) => {
		if (!diff || busy) return;
		setBusy(true);
		try {
			if (saveTimerRef.current !== null) {
				window.clearTimeout(saveTimerRef.current);
				saveTimerRef.current = null;
			}
			const currentText = effectiveAfterText;
			const nextDisk = applyHunkRevert(effectiveBeforeText, currentText, hunk);
			await flushPendingSave();
			const ok = await revertReviewHunk(
				vaultPath,
				diff.relPath,
				currentText,
				nextDisk,
				expected,
			);
			if (ok) {
				lastDiskTextRef.current = nextDisk;
				sourceEditorRef.current?.setDocContent(nextDisk);
				await loadDiff();
			}
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	if (loading && !diff) {
		return (
			<div className="flex h-full items-center justify-center text-muted-foreground text-xs">
				<LoaderCircle className="mr-1.5 size-3.5 animate-spin" aria-hidden />
			</div>
		);
	}

	if (error) {
		return (
			<div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-xs">
				<p className="text-muted-foreground">{error}</p>
				<Button
					type="button"
					variant="outline"
					size="sm"
					onClick={() => void loadDiff()}
				>
					{t("sidebarTabs.retry")}
				</Button>
			</div>
		);
	}

	if (!diff) return null;

	const visibleProseEntries = (() => {
		let nextChangeIndex = 0;
		return (prose?.blocks ?? []).map((block) => ({
			block,
			changeIndex: block.kind === "unchanged" ? undefined : nextChangeIndex++,
		}));
	})();
	const visibleUnifiedEntries = (() => {
		let nextHunkIndex = 0;
		return (unified?.items ?? []).map((item) => ({
			item,
			changeIndex: item.kind === "hunk" ? nextHunkIndex++ : undefined,
		}));
	})();

	const activeDisplayIndex = Math.min(
		Math.max(1, changeTargetCount),
		Math.max(1, activeChangeIndex + 1),
	);

	return (
		<div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background">
			<div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-(--hairline) border-b bg-muted/25 px-2.5 py-1.5">
				<div className="flex items-center gap-1.5">
					<span
						className={cn(
							"inline-flex size-5 items-center justify-center rounded font-sans font-semibold text-caption leading-none",
							statusBadgeTone(diff.status),
						)}
					>
						{statusLetter(diff.status)}
					</span>
					<DiffStatCounts
						added={liveStats.addedWords}
						removed={liveStats.removedWords}
						className="text-xs"
					/>
					{isHistoricalSnapshot ? (
						<span className="rounded-full bg-muted px-1.5 py-0.5 text-micro text-muted-foreground">
							{!confirmed
								? t("reviewDiff.snapshotBadge")
								: t("reviewDiff.confirmedBadge")}
						</span>
					) : !canMutateLive ? (
						<span className="rounded-full bg-success-surface px-1.5 py-0.5 text-micro text-success-ink">
							{t("reviewDiff.confirmedBadge")}
						</span>
					) : null}
				</div>

				<div className="flex items-center gap-1">
					{isMd ? (
						<div className="flex items-center rounded-md border border-(--hairline) bg-background p-0.5">
							<button
								type="button"
								onClick={() => {
									void flushPendingSave();
									setMode("prose");
									setHighlightedChangeIndex(null);
								}}
								className={cn(
									"inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption transition-colors",
									mode === "prose"
										? "bg-muted font-medium text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
								title={t("reviewDiff.proseMode")}
							>
								<Eye className="size-3" aria-hidden />
								<span>{t("reviewDiff.proseMode")}</span>
							</button>
							<button
								type="button"
								onClick={() => {
									setMode("unified");
									setHighlightedChangeIndex(null);
								}}
								className={cn(
									"inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-caption transition-colors",
									mode === "unified"
										? "bg-muted font-medium text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
								title={t("reviewDiff.unifiedMode")}
							>
								<Code2 className="size-3" aria-hidden />
								<span>{t("reviewDiff.unifiedMode")}</span>
							</button>
						</div>
					) : null}

					{canMutateLive ? (
						<>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								disabled={busy}
								onClick={() => void handleRevertFile()}
								aria-label={t("reviewDiff.revert")}
								title={t("reviewDiff.revert")}
								className="text-muted-foreground hover:text-destructive-ink"
							>
								<Undo2 className="size-3.5" aria-hidden />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								disabled={busy}
								onClick={() => void handleAcceptFile()}
								aria-label={t("reviewDiff.accept")}
								title={t("reviewDiff.accept")}
								className="text-muted-foreground hover:text-success-ink"
							>
								<Check className="size-3.5" aria-hidden />
							</Button>
						</>
					) : null}
				</div>
			</div>

			<div className="relative min-h-0 flex-1 overflow-hidden">
				{showEditableSource ? (
					<SidebarSourceDiffEditor
						key={relPath}
						relPath={relPath}
						beforeText={effectiveBeforeText}
						value={effectiveAfterText}
						canMutateLive={canMutateLive}
						busy={busy}
						revertLabel={t("reviewDiff.revertHunk")}
						acceptLabel={t("reviewDiff.acceptHunk")}
						onChange={handleSourceEditorChange}
						onBaselineChange={handleSourceBaselineChange}
						onSaveShortcut={() => void flushPendingSave()}
						onNavigationMetricsChange={recomputeJumpTargets}
						onUserScroll={() => {
							pendingJumpRef.current = null;
						}}
						editorRef={sourceEditorRef}
					/>
				) : (
					<div
						ref={scrollRef}
						className="agentero-scroll h-full overflow-y-auto"
					>
						{!unified?.hasChanges ? (
							<div className="flex h-full items-center justify-center px-4 text-muted-foreground text-xs">
								{t("reviewDiff.noDifferences")}
							</div>
						) : mode === "prose" && prose ? (
							<div
								ref={contentRef}
								className="mx-auto flex max-w-2xl flex-col gap-2.5 px-4 pt-4 pb-24"
							>
								{visibleProseEntries.map(({ block, changeIndex }) => (
									<PreviewDiffBlock
										key={block.id}
										block={block}
										changeIndex={changeIndex}
										highlighted={
											changeIndex !== undefined &&
											highlightedChangeIndex === changeIndex
										}
									/>
								))}
							</div>
						) : (
							<div
								ref={contentRef}
								className="flex flex-col divide-y divide-border/50 pb-24"
							>
								{visibleUnifiedEntries.map(({ item, changeIndex }) => {
									if (item.kind === "context") {
										return (
											<div key={item.id} className="py-0.5">
												{item.lines.map((line) => (
													<UnifiedLineRow
														key={diffLineKey(item.id, line)}
														line={line}
													/>
												))}
											</div>
										);
									}

									if (item.kind === "collapsed") {
										const isExpanded = Boolean(expandedCollapsed[item.id]);
										if (isExpanded) {
											return (
												<div key={item.id} className="py-0.5">
													{item.lines.map((line) => (
														<UnifiedLineRow
															key={diffLineKey(item.id, line)}
															line={line}
														/>
													))}
												</div>
											);
										}
										return (
											<button
												key={item.id}
												type="button"
												onClick={() =>
													setExpandedCollapsed((prev) => ({
														...prev,
														[item.id]: true,
													}))
												}
												className="flex w-full items-center justify-center gap-1.5 bg-muted/35 py-1 text-caption text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
											>
												<ChevronsUpDown className="size-3" aria-hidden />
												<span>
													{t("reviewDiff.showUnchangedLines", {
														count: item.lines.length,
													})}
												</span>
											</button>
										);
									}

									const { hunk } = item;
									const isHighlighted =
										changeIndex !== undefined &&
										highlightedChangeIndex === changeIndex;
									return (
										<div
											key={`hunk-${hunk.index}`}
											data-diff-change-index={changeIndex}
											className={cn(
												"group/diff-block flex flex-col transition-shadow",
												isHighlighted && "ring-1 ring-primary/40 ring-inset",
											)}
										>
											<div className="flex items-center justify-between bg-muted/45 px-2.5 py-1 font-mono text-caption text-muted-foreground">
												<span>
													@@ -{hunk.oldStart},{hunk.oldCount} +{hunk.newStart},
													{hunk.newCount} @@
												</span>
												{canMutateLive ? (
													<div className="pointer-events-none flex scale-[0.97] items-center gap-0.5 opacity-0 transition-[opacity,transform] duration-(--motion-duration-fast) ease-(--motion-ease-out) focus-within:pointer-events-auto focus-within:scale-100 focus-within:opacity-100 group-hover/diff-block:pointer-events-auto group-hover/diff-block:scale-100 group-hover/diff-block:opacity-100 motion-reduce:transition-none">
														<Button
															type="button"
															variant="ghost"
															size="icon-xs"
															disabled={busy}
															className="size-6.5 text-muted-foreground hover:text-destructive-ink"
															onClick={() => void handleRevertHunk(hunk)}
															aria-label={t("reviewDiff.revertHunk")}
															title={t("reviewDiff.revertHunk")}
														>
															<Undo2 className="size-3.5" aria-hidden />
														</Button>
														<Button
															type="button"
															variant="ghost"
															size="icon-xs"
															disabled={busy}
															className="size-6.5 text-muted-foreground hover:text-success-ink"
															onClick={() => void handleAcceptHunk(hunk)}
															aria-label={t("reviewDiff.acceptHunk")}
															title={t("reviewDiff.acceptHunk")}
														>
															<Check className="size-3.5" aria-hidden />
														</Button>
													</div>
												) : null}
											</div>
											<div className="py-0.5">
												{hunk.lines.map((line) => (
													<UnifiedLineRow
														key={diffLineKey(`h-${hunk.index}`, line)}
														line={line}
													/>
												))}
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>
				)}

				{hasJumpableChanges ? (
					<div className="apple-glass-dock absolute right-3 bottom-3 z-(--z-sticky) flex flex-col items-center rounded-full p-0.5">
						<button
							type="button"
							disabled={jumpTargets.prevIndex === null}
							onClick={() => jumpToChange("prev")}
							aria-label={t("reviewDiff.prevChange")}
							title={t("reviewDiff.prevChange")}
							className="inline-flex size-7 items-center justify-center rounded-full text-foreground/85 transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
						>
							<ChevronUp className="size-4" aria-hidden />
						</button>
						<span
							className="min-w-7 select-none px-1 py-0.5 text-center font-medium font-sans text-micro text-muted-foreground leading-none tabular-nums"
							aria-live="polite"
						>
							{activeDisplayIndex}/{changeTargetCount}
						</span>
						<button
							type="button"
							disabled={jumpTargets.nextIndex === null}
							onClick={() => jumpToChange("next")}
							aria-label={t("reviewDiff.nextChange")}
							title={t("reviewDiff.nextChange")}
							className="inline-flex size-7 items-center justify-center rounded-full text-foreground/85 transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-35"
						>
							<ChevronDown className="size-4" aria-hidden />
						</button>
					</div>
				) : null}
			</div>
		</div>
	);
}
