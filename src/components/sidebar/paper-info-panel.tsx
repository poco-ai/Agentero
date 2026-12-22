import {
	BookOpen,
	Calendar,
	ChevronRight,
	ExternalLink,
	FileCode2,
	Library,
	Loader2,
	Pencil,
	Quote,
	Tag,
	Users,
} from "lucide-react";
import {
	type ComponentProps,
	type ComponentType,
	forwardRef,
	type KeyboardEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	SiArxiv,
	SiDoi,
	SiGithub,
	SiHuggingface,
	SiModelscope,
	SiZhihu,
} from "react-icons/si";
import {
	AlphaXivIcon,
	OpenReviewIcon,
} from "@/components/icons/paper-service-icons";
import { EditablePaperTag } from "@/components/library/editable-paper-tag";
import { PaperTagRemoveButton } from "@/components/library/paper-tag-chip";
import { TagColorPalette } from "@/components/library/tag-color-palette";
import {
	TagSuggestionList,
	useLibraryTagSuggestions,
} from "@/components/paper/paper-tag-picker";
import { PaperTitle } from "@/components/paper/paper-title";
import { MathText } from "@/components/shared/math-text";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { useChromeLayoutStore, useSettings } from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import {
	clampPaperInfoHeightPx,
	PAPER_INFO_MIN_HEIGHT_PX,
	setPaperInfoLayout,
} from "@/lib/layout";
import type { PaperMetadata } from "@/lib/paper";
import { paperLinkTargets } from "@/lib/paper/external-links";
import { setEditMetaDraft } from "@/lib/paper/library-store";
import { publicationDateText } from "@/lib/paper/publication-date";
import { paperHasTag, resolveTagForPaper } from "@/lib/paper/tag-catalog";
import {
	coercePaperTags,
	editablePaperTags,
	isEditablePaperTag,
	normalizePaperTags,
	type PaperTag,
	withPaperTagColor,
} from "@/lib/paper/tags";
import { venueInfo } from "@/lib/paper/venue-info";
import {
	buildPaperZhihuDraft,
	copyPaperZhihuDraft,
	type ZhihuDraft,
} from "@/lib/paper/zhihu-ask";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import { type TagColorId, tagSwatchStyle } from "@/lib/ui/tag-colors";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getVaultPath } from "@/lib/vault/store";
import { ZHIHU_HOME_URL } from "@/lib/zhihu";

type PaperInfoPanelProps = {
	meta: PaperMetadata | null;
	className?: string;
	/** Persist tags to catalog. Required for editing. */
	onTagsChange?: (tags: PaperTag[]) => Promise<void> | void;
};

function MetaRow({
	icon: Icon,
	label,
	children,
}: {
	icon: ComponentType<{ className?: string }>;
	label: string;
	children: ReactNode;
}) {
	return (
		<div className="flex items-center gap-2 px-3 py-1.5">
			<Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
			<div className="min-w-0 flex-1">
				<span className="sr-only">{label}</span>
				<div className="text-sm leading-snug text-foreground">{children}</div>
			</div>
		</div>
	);
}

/** Single-click-to-copy value control, same interaction as Library cells. */
function CopyValue({
	text,
	label,
	className,
	onCopy,
	children,
}: {
	text: string;
	label: string;
	className?: string;
	onCopy: (text: string, label: string) => void;
	children?: ReactNode;
}) {
	const { t } = useTranslation("sidebar");
	const hint = t("paperInfo.copyHint", { label });
	return (
		<button
			type="button"
			title={hint}
			aria-label={hint}
			onClick={() => onCopy(text, label)}
			className={cn(
				"block w-full cursor-pointer select-text rounded-sm text-left",
				"hover:bg-muted/60 hover:text-foreground",
				"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
			)}
		>
			{/* No `block` here: it sorts after line-clamp-* and would override display:-webkit-box. */}
			{children ?? <MathText text={text} className={cn("w-full", className)} />}
		</button>
	);
}

function LinkChip({
	href,
	label,
	icon,
}: {
	href: string;
	label: string;
	icon?: ReactNode;
}) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noreferrer"
			aria-label={label}
			title={label}
			className={cn(
				"inline-flex items-center gap-1 rounded-md border bg-background px-1.5 py-0.5",
				"h-6 min-w-0 flex-1 justify-center text-caption leading-none text-muted-foreground transition-colors",
				"hover:bg-muted hover:text-foreground",
				"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
			)}
		>
			{icon}
			<span className="min-w-0 truncate @max-[18rem]/paper-links:hidden">
				{label}
			</span>
			<ExternalLink
				className="size-2.5 shrink-0 opacity-70 @max-[18rem]/paper-links:hidden"
				aria-hidden
			/>
		</a>
	);
}

function ServiceLinkChip({
	href,
	label,
	icon,
}: {
	href: string;
	label: string;
	icon: ReactNode;
}) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noreferrer"
			aria-label={label}
			title={label}
			className={cn(
				"inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-md border bg-background px-1.5",
				"text-caption leading-none text-muted-foreground transition-colors",
				"hover:bg-muted hover:text-foreground",
				"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
			)}
		>
			{icon}
			<span className="min-w-0 truncate @max-[18rem]/paper-links:hidden">
				{label}
			</span>
			<ExternalLink
				className="size-2.5 shrink-0 opacity-70 @max-[18rem]/paper-links:hidden"
				aria-hidden
			/>
		</a>
	);
}

const ServiceActionChip = forwardRef<
	HTMLButtonElement,
	ComponentProps<"button"> & { label: string; icon: ReactNode }
>(function ServiceActionChip({ label, icon, className, ...props }, ref) {
	return (
		<button
			ref={ref}
			type="button"
			title={label}
			aria-label={label}
			{...props}
			className={cn(
				"inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-md border bg-background px-1.5",
				"text-caption leading-none text-muted-foreground transition-colors",
				"hover:bg-muted hover:text-foreground",
				"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
				"disabled:pointer-events-none disabled:opacity-60",
				className,
			)}
		>
			{icon}
			<span className="min-w-0 truncate @max-[18rem]/paper-links:hidden">
				{label}
			</span>
			<ExternalLink
				className="size-2.5 shrink-0 opacity-70 @max-[18rem]/paper-links:hidden"
				aria-hidden
			/>
		</button>
	);
});

function TagsEditor({
	tags,
	disabled,
	onChange,
}: {
	tags: PaperTag[] | unknown;
	disabled?: boolean;
	onChange: (tags: PaperTag[]) => void;
}) {
	const { t } = useTranslation("sidebar");
	const listId = useId();
	const [draft, setDraft] = useState("");
	const [draftColor, setDraftColor] = useState<TagColorId | null>(null);
	const [colorOpen, setColorOpen] = useState(false);
	const [focused, setFocused] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const [activeIndex, setActiveIndex] = useState(-1);
	const [busy, setBusy] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const anchorRef = useRef({
		getBoundingClientRect: () =>
			inputRef.current?.getBoundingClientRect() ?? new DOMRect(),
	});
	const allTags = coercePaperTags(tags);
	const list = editablePaperTags(allTags);
	const { catalogTags, matches, trimmedQuery } = useLibraryTagSuggestions(
		draft,
		{ exclude: list },
	);
	const suggestionsOpen =
		!disabled &&
		!busy &&
		focused &&
		!colorOpen &&
		!dismissed &&
		trimmedQuery.length > 0 &&
		matches.length > 0;
	const clampedActiveIndex =
		activeIndex >= 0 && activeIndex < matches.length ? activeIndex : -1;

	const commit = async (next: PaperTag[]) => {
		const hidden = allTags.filter((tag) => !isEditablePaperTag(tag));
		const normalized = normalizePaperTags([...hidden, ...next]);
		setBusy(true);
		try {
			await onChange(normalized);
		} finally {
			setBusy(false);
		}
	};

	const selectSuggestion = (tag: PaperTag) => {
		if (busy || disabled) return;
		setDraft("");
		setDismissed(false);
		setActiveIndex(-1);
		void commit([...list, tag]);
		inputRef.current?.focus();
	};

	const addTag = () => {
		if (busy || disabled) return;
		const next = resolveTagForPaper(catalogTags, draft, draftColor);
		if (!next) return;
		setDraft("");
		setDismissed(false);
		setActiveIndex(-1);
		if (paperHasTag(list, next.name)) return;
		// Keep selected color for consecutive tags of the same theme.
		void commit([...list, next]);
	};

	const removeTag = (name: string) => {
		if (busy || disabled) return;
		void commit(
			list.filter(
				(x) => x.name.toLocaleLowerCase() !== name.toLocaleLowerCase(),
			),
		);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.nativeEvent.isComposing || e.keyCode === 229) return;
		if (suggestionsOpen) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setActiveIndex((prev) =>
					prev < 0 || prev >= matches.length - 1 ? 0 : prev + 1,
				);
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setActiveIndex((prev) =>
					prev <= 0 || prev >= matches.length ? matches.length - 1 : prev - 1,
				);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				setDismissed(true);
				setActiveIndex(-1);
				return;
			}
		}
		if (e.key === "Enter") {
			e.preventDefault();
			if (suggestionsOpen && clampedActiveIndex >= 0) {
				const selected = matches[clampedActiveIndex];
				if (selected) {
					selectSuggestion(selected);
					return;
				}
			}
			addTag();
		} else if (e.key === "Backspace" && !draft && list.length > 0) {
			const last = list[list.length - 1];
			if (last) removeTag(last.name);
		}
	};

	const draftSwatch = tagSwatchStyle(draftColor);

	return (
		<div className="flex flex-col gap-1.5">
			{/* Input first so Zotero papers with many imported tags still show "Add tag…" without scrolling past chips. */}
			{disabled ? null : (
				<div className="relative">
					<Input
						ref={inputRef}
						value={draft}
						role="combobox"
						aria-expanded={suggestionsOpen}
						aria-autocomplete="list"
						aria-controls={suggestionsOpen ? listId : undefined}
						aria-activedescendant={
							suggestionsOpen && clampedActiveIndex >= 0
								? `${listId}-opt-${clampedActiveIndex}`
								: undefined
						}
						onFocus={() => setFocused(true)}
						onBlur={() => {
							setFocused(false);
							setActiveIndex(-1);
						}}
						onChange={(e) => {
							setDraft(e.target.value);
							setDismissed(false);
							setActiveIndex(-1);
						}}
						onKeyDown={onKeyDown}
						placeholder={t("paperInfo.addTag")}
						aria-label={t("paperInfo.addTag")}
						disabled={busy}
						className="h-7 border-dashed py-0 pr-8 pl-2 text-xs"
					/>
					<Popover open={colorOpen} onOpenChange={setColorOpen}>
						<PopoverTrigger asChild>
							<button
								type="button"
								data-tag-color-picker
								disabled={busy}
								className={cn(
									"absolute top-1/2 right-1 flex size-4 -translate-y-1/2 items-center justify-center",
									"overflow-hidden rounded-full bg-background ring-1 ring-border/70 transition-colors",
									"hover:ring-foreground/30",
									"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
									"disabled:pointer-events-none disabled:opacity-50",
								)}
								style={draftSwatch}
								aria-label={t("paperInfo.tagColor")}
								title={t("paperInfo.tagColor")}
							>
								{draftColor == null ? (
									<span
										className="pointer-events-none absolute top-1/2 left-[-20%] h-px w-[140%] -translate-y-1/2 rotate-45 bg-red-500"
										aria-hidden
									/>
								) : null}
								<span className="sr-only">{t("paperInfo.tagColor")}</span>
							</button>
						</PopoverTrigger>
						<PopoverContent
							data-tag-color-picker
							side="top"
							align="end"
							sideOffset={6}
							className="w-auto p-2"
							onOpenAutoFocus={(e) => e.preventDefault()}
						>
							<TagColorPalette
								color={draftColor}
								onChange={(color) => {
									setDraftColor(color);
									setColorOpen(false);
									inputRef.current?.focus();
								}}
							/>
						</PopoverContent>
					</Popover>
					<Popover open={suggestionsOpen} modal={false}>
						<PopoverAnchor virtualRef={anchorRef} />
						<PopoverContent
							data-tag-suggestions
							side="bottom"
							align="start"
							sideOffset={4}
							className="w-(--radix-popover-anchor-width) min-w-40 p-1"
							onOpenAutoFocus={(e) => e.preventDefault()}
							onCloseAutoFocus={(e) => e.preventDefault()}
							onInteractOutside={(e) => {
								if (inputRef.current?.contains(e.target as Node)) {
									e.preventDefault();
								}
							}}
						>
							<TagSuggestionList
								id={listId}
								matches={matches}
								activeIndex={clampedActiveIndex}
								onHoverIndex={setActiveIndex}
								onSelectTag={selectSuggestion}
							/>
						</PopoverContent>
					</Popover>
				</div>
			)}
			{list.length > 0 ? (
				<div className="flex flex-wrap gap-1">
					{list.map((tag) => (
						<EditablePaperTag
							key={tag.name}
							tag={tag}
							disabled={disabled || busy}
							onColorChange={(color) =>
								commit(withPaperTagColor(list, tag.name, color))
							}
							trailing={
								disabled ? null : (
									<PaperTagRemoveButton
										tagName={tag.name}
										label={t("paperInfo.removeTag", { tag: tag.name })}
										disabled={busy}
										onRemove={removeTag}
									/>
								)
							}
						/>
					))}
				</div>
			) : null}
		</div>
	);
}

const MIN_CONTENT_HEIGHT = PAPER_INFO_MIN_HEIGHT_PX;
const HEADER_HEIGHT = 32;

export function PaperInfoPanel({
	meta,
	className,
	onTagsChange,
}: PaperInfoPanelProps) {
	const { t } = useTranslation("sidebar");
	const easyScholarRanks = useSettings((s) => s.easyScholarRanks);
	const persistedPaperInfo = useChromeLayoutStore(
		(s) => s.chrome.panels.paperInfo,
	);
	const open = persistedPaperInfo.open;
	const [dragHeight, setDragHeight] = useState<number | null>(null);
	const [containerHeight, setContainerHeight] = useState<number | undefined>(
		undefined,
	);
	const panelRef = useRef<HTMLDivElement>(null);
	/** Disable height transition while the user is dragging the resize handle. */
	const [isDragging, setIsDragging] = useState(false);
	/** Building the Zhihu question draft (Host round trip + optional translation). */
	const [zhihuBusy, setZhihuBusy] = useState(false);
	/** Last generated draft, shown in a popover so the user can inspect it. */
	const [zhihuDraft, setZhihuDraft] = useState<ZhihuDraft | null>(null);
	const [zhihuDraftOpen, setZhihuDraftOpen] = useState(false);
	const dragRef = useRef<{
		startY: number;
		startHeight: number;
		collapseOnRelease: boolean;
		currentHeight: number;
	} | null>(null);

	useEffect(() => {
		const parent = panelRef.current?.parentElement;
		if (!parent || typeof ResizeObserver === "undefined") return;
		const measure = () => {
			const h = parent.clientHeight;
			if (h > 0) setContainerHeight(h);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(parent);
		return () => observer.disconnect();
	}, []);

	const contentHeight = clampPaperInfoHeightPx(
		dragHeight ?? persistedPaperInfo.heightPx,
		containerHeight,
	);

	const onHandlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return;
		dragRef.current = {
			startY: e.clientY,
			startHeight: contentHeight,
			collapseOnRelease: false,
			currentHeight: contentHeight,
		};
		setIsDragging(true);
		e.currentTarget.setPointerCapture(e.pointerId);
	};

	const onHandlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		// Dragging up grows the panel.
		const next = drag.startHeight + (drag.startY - e.clientY);
		drag.collapseOnRelease = next <= MIN_CONTENT_HEIGHT;
		const clamped = clampPaperInfoHeightPx(next, containerHeight);
		drag.currentHeight = clamped;
		setDragHeight(clamped);
	};

	const onHandlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (!drag) return;
		dragRef.current = null;
		setIsDragging(false);
		setDragHeight(null);
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
		if (drag.collapseOnRelease) {
			setPaperInfoLayout({ open: false });
		} else {
			setPaperInfoLayout({ heightPx: drag.currentHeight });
		}
	};

	const onHandleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		const step = e.shiftKey ? 48 : 16;
		let next: number | null = null;
		if (e.key === "ArrowUp") {
			next = clampPaperInfoHeightPx(contentHeight + step, containerHeight);
		} else if (e.key === "ArrowDown") {
			next = clampPaperInfoHeightPx(contentHeight - step, containerHeight);
		}
		if (next == null) return;
		e.preventDefault();
		if (e.key === "ArrowDown" && contentHeight <= MIN_CONTENT_HEIGHT) {
			setPaperInfoLayout({ open: false });
			return;
		}
		setPaperInfoLayout({ heightPx: next });
	};

	const resizable = open && Boolean(meta);
	const vaultPath = getVaultPath();
	const canEditMeta =
		Boolean(meta) && !!vaultPath && !isRemoteVaultHandle(vaultPath);
	const targets = paperLinkTargets(meta);
	const arxivId = targets.arxivId;
	/** DOI-identified paper (no arXiv id): link the DOI instead of the arXiv page. */
	const doi = arxivId ? null : targets.doi;
	/** Identifier shown next to the panel heading. */
	const paperId = arxivId ?? doi;
	const paperIdLabel = arxivId ? t("paperInfo.arxivId") : t("paperInfo.doi");
	const modelScopeUrl = targets.modelScopeUrl;
	const alphaXivUrl = targets.alphaXivUrl;
	const huggingFaceUrl = targets.huggingFaceUrl;
	const codeRepoUrl = targets.codeRepoUrl;
	const openreviewUrl = targets.openreviewUrl;
	const showPdf =
		(!targets.arxivUrl && !targets.doiUrl) ||
		(openreviewUrl && targets.pdfUrl !== targets.arxivUrl);
	const venue = meta ? venueInfo(meta, easyScholarRanks) : null;

	const copyField = async (text: string | null | undefined, label: string) => {
		const value = text?.trim();
		if (!value) return;
		await copyTextToClipboard(value, {
			successMessage: t("paperInfo.copied", { label }),
			errorMessage: t("paperInfo.copyFailed"),
			successNotify: {
				duration: 1500,
				id: "paper-info-copied",
			},
		});
	};

	/**
	 * "去知乎提问": build a question draft from the current paper (title
	 * translated via Zhida when a secret is set), show it, copy it, then open
	 * Zhihu. A desktop app cannot fill Zhihu's ask modal, so the draft lands on
	 * the clipboard for the user to paste.
	 */
	const askOnZhihu = async () => {
		if (!meta || zhihuBusy) return;
		setZhihuBusy(true);
		try {
			const draft = await buildPaperZhihuDraft(meta);
			setZhihuDraft(draft);
			setZhihuDraftOpen(true);
			await copyPaperZhihuDraft(draft);
			openExternalUrl(ZHIHU_HOME_URL);
		} catch (e) {
			notifyError(errorText(e));
		} finally {
			setZhihuBusy(false);
		}
	};

	return (
		<div
			ref={panelRef}
			data-paper-info
			className={cn(
				"relative flex min-h-0 shrink-0 flex-col overflow-hidden border-t",
				// Match rail collapse: 200ms ease-out. Skip while resizing.
				!isDragging &&
					"transition-[height] duration-200 ease-[cubic-bezier(0.25,1,0.5,1)]",
				className,
			)}
			style={{ height: open ? contentHeight + HEADER_HEIGHT : HEADER_HEIGHT }}
		>
			{resizable ? (
				// biome-ignore lint/a11y/useSemanticElements: a focusable drag separator cannot be a native <hr>
				<div
					role="separator"
					aria-orientation="horizontal"
					aria-label={t("paperInfo.resize")}
					aria-valuenow={Math.round(contentHeight)}
					aria-valuemin={MIN_CONTENT_HEIGHT}
					title={t("paperInfo.resize")}
					tabIndex={0}
					onPointerDown={onHandlePointerDown}
					onPointerMove={onHandlePointerMove}
					onPointerUp={onHandlePointerUp}
					onPointerCancel={onHandlePointerUp}
					onLostPointerCapture={() => {
						if (!dragRef.current) return;
						dragRef.current = null;
						setDragHeight(null);
						setIsDragging(false);
					}}
					onKeyDown={onHandleKeyDown}
					className={cn(
						// Sits on the panel's top border; wider invisible hit area.
						"absolute inset-x-0 -top-[3px] z-10 h-[7px] cursor-row-resize outline-none",
						"after:absolute after:inset-x-0 after:top-[3px] after:h-px after:content-['']",
						"hover:after:bg-foreground/25 focus-visible:after:bg-foreground/35",
					)}
				/>
			) : null}
			<Collapsible
				open={open}
				onOpenChange={(nextOpen) => setPaperInfoLayout({ open: nextOpen })}
				className="flex min-h-0 flex-1 flex-col"
			>
				<div className="flex h-8 min-h-8 shrink-0 items-center pr-1.5">
					<CollapsibleTrigger
						className={cn(
							"flex min-w-0 flex-1 items-center gap-1.5 px-2 text-left outline-none",
							"text-muted-foreground text-sm font-medium",
							"hover:text-foreground",
							"focus-visible:ring-1 focus-visible:ring-ring",
						)}
					>
						<ChevronRight
							className={cn(
								"size-3.5 shrink-0 transition-transform",
								open && "rotate-90",
							)}
							aria-hidden
						/>
						<span className="truncate">{t("paperInfo.info")}</span>
					</CollapsibleTrigger>
					{paperId ? (
						<button
							type="button"
							title={t("paperInfo.copyHint", { label: paperIdLabel })}
							aria-label={t("paperInfo.copyHint", { label: paperIdLabel })}
							onClick={() => void copyField(paperId, paperIdLabel)}
							className={cn(
								"min-w-0 max-w-[55%] shrink truncate px-1",
								"text-caption text-muted-foreground tabular-nums transition-colors",
								"hover:text-foreground",
								"focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
							)}
						>
							{paperId}
						</button>
					) : null}
				</div>
				{/* forceMount: keep body mounted so the outer height transition
				    can clip it closed instead of unmounting on the first frame. */}
				<CollapsibleContent
					forceMount
					className={cn(
						"flex min-h-0 flex-1 flex-col",
						!open && "pointer-events-none",
					)}
					aria-hidden={!open}
				>
					{!meta ? (
						<p className="px-3 pb-3 text-muted-foreground text-xs leading-snug">
							{t("paperInfo.selectPrompt")}
						</p>
					) : (
						<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
							<MetaRow icon={BookOpen} label={t("paperInfo.title")}>
								<CopyValue
									text={meta.title}
									label={t("paperInfo.title")}
									onCopy={copyField}
								>
									<PaperTitle
										text={meta.title}
										className="w-full line-clamp-2"
									/>
								</CopyValue>
							</MetaRow>
							{meta.authors?.length ? (
								<MetaRow icon={Users} label={t("paperInfo.authors")}>
									<CopyValue
										text={meta.authors.join(", ")}
										label={t("paperInfo.authors")}
										onCopy={copyField}
										className="line-clamp-2"
									/>
								</MetaRow>
							) : null}
							{publicationDateText(meta) ? (
								<MetaRow icon={Calendar} label={t("paperInfo.date")}>
									{publicationDateText(meta)}
								</MetaRow>
							) : null}
							<MetaRow icon={Library} label={t("paperInfo.publication")}>
								{venue && venue.status !== "none" && venue.name ? (
									<div className="flex min-w-0 flex-col gap-0.5">
										<div className="flex min-w-0 items-center gap-1.5">
											<span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground leading-none">
												{t(`papersLibrary.venueStatus.${venue.status}`)}
											</span>
											<CopyValue
												text={venue.name}
												label={t("paperInfo.publication")}
												onCopy={copyField}
												className="line-clamp-2"
											/>
										</div>
										{venue.metrics.length ? (
											<span className="text-caption text-muted-foreground/80">
												{venue.metrics.join(" · ")}
											</span>
										) : null}
										{venue.inferred ? (
											<span className="text-caption text-muted-foreground/70">
												{t("papersLibrary.venueStatus.inferred")}
											</span>
										) : null}
									</div>
								) : (
									<span className="text-muted-foreground">-</span>
								)}
							</MetaRow>
							{meta.citation_count != null ? (
								<MetaRow icon={Quote} label={t("papersLibrary.colCitations")}>
									<span className="tabular-nums">
										{new Intl.NumberFormat(undefined).format(
											meta.citation_count,
										)}
									</span>
								</MetaRow>
							) : null}
							<MetaRow icon={Tag} label={t("paperInfo.tags")}>
								<TagsEditor
									tags={meta.tags ?? []}
									// Editable whenever parent can persist; path is resolved in App
									// Prefer catalog path; else open paper folder.
									disabled={!onTagsChange}
									onChange={async (tags) => {
										if (onTagsChange) await onTagsChange(tags);
									}}
								/>
							</MetaRow>
							<div className="@container/paper-links flex flex-col gap-1.5 px-3 pt-1.5">
								<div
									className={cn(
										"flex items-center gap-1.5",
										openreviewUrl ? "flex-wrap" : "flex-nowrap overflow-hidden",
									)}
								>
									{targets.arxivUrl ? (
										<LinkChip
											href={targets.arxivUrl}
											label={t("paperInfo.arxiv")}
											icon={
												<SiArxiv
													className="size-3.5 shrink-0 text-[#B31B1B]"
													aria-hidden
												/>
											}
										/>
									) : null}
									{targets.doiUrl ? (
										<LinkChip
											href={targets.doiUrl}
											label={t("paperInfo.doi")}
											icon={
												<SiDoi
													className="size-3.5 shrink-0 text-[#FCA2BD]"
													aria-hidden
												/>
											}
										/>
									) : null}
									{showPdf && targets.pdfUrl ? (
										<LinkChip
											href={targets.pdfUrl}
											label={t("paperInfo.pdf")}
										/>
									) : null}
									{alphaXivUrl ? (
										<ServiceLinkChip
											href={alphaXivUrl}
											label={t("paperInfo.alphaXiv")}
											icon={
												<AlphaXivIcon className="size-3.5 shrink-0 text-[#B33131]" />
											}
										/>
									) : null}
									{modelScopeUrl ? (
										<ServiceLinkChip
											href={modelScopeUrl}
											label={t("paperInfo.modelscopeInterpretation")}
											icon={
												<SiModelscope
													className="size-3.5 shrink-0 text-[#624AFF]"
													aria-hidden
												/>
											}
										/>
									) : null}
									<Popover
										open={zhihuDraftOpen && Boolean(zhihuDraft)}
										onOpenChange={setZhihuDraftOpen}
									>
										<PopoverTrigger asChild>
											<ServiceActionChip
												label={t("paperInfo.zhihu")}
												title={t("paperInfo.zhihuAskHint")}
												onClick={() => void askOnZhihu()}
												disabled={zhihuBusy}
												icon={
													zhihuBusy ? (
														<Loader2
															className="size-3.5 shrink-0 animate-spin"
															aria-hidden
														/>
													) : (
														<SiZhihu
															className="size-3.5 shrink-0 text-[#0084FF]"
															aria-hidden
														/>
													)
												}
											/>
										</PopoverTrigger>
										<PopoverContent
											side="top"
											align="start"
											className="w-80 gap-2 p-3"
										>
											{zhihuDraft ? (
												<div className="flex flex-col gap-2">
													<div className="text-xs font-medium text-muted-foreground">
														{t("paperInfo.zhihuDraftHeading")}
													</div>
													<div className="rounded-md border bg-muted/40 p-2">
														<div className="break-words font-medium text-foreground text-xs">
															{zhihuDraft.title}
														</div>
														<div className="agentero-scroll mt-1.5 max-h-52 overflow-y-auto whitespace-pre-wrap break-words text-caption text-muted-foreground">
															{zhihuDraft.body}
														</div>
													</div>
													<div>
														<Button
															type="button"
															variant="outline"
															size="xs"
															onClick={() =>
																void copyPaperZhihuDraft(zhihuDraft)
															}
														>
															{t("paperInfo.zhihuDraftCopy")}
														</Button>
													</div>
												</div>
											) : null}
										</PopoverContent>
									</Popover>
								</div>
								{codeRepoUrl ||
								huggingFaceUrl ||
								openreviewUrl ||
								targets.htmlUrl ? (
									<div
										className={cn(
											"flex items-center gap-1.5",
											openreviewUrl
												? "flex-wrap"
												: "flex-nowrap overflow-hidden",
										)}
									>
										{targets.htmlUrl ? (
											<ServiceLinkChip
												href={targets.htmlUrl}
												label="HTML"
												icon={
													<FileCode2
														className="size-3.5 shrink-0"
														aria-hidden
													/>
												}
											/>
										) : null}
										{codeRepoUrl ? (
											<ServiceLinkChip
												href={codeRepoUrl}
												label={t("paperInfo.codeRepo")}
												icon={
													<SiGithub className="size-3.5 shrink-0" aria-hidden />
												}
											/>
										) : null}
										{huggingFaceUrl ? (
											<ServiceLinkChip
												href={huggingFaceUrl}
												label={t("paperInfo.huggingface")}
												icon={
													<SiHuggingface
														className="size-3.5 shrink-0 text-[#FF9D00]"
														aria-hidden
													/>
												}
											/>
										) : null}
										{openreviewUrl ? (
											<ServiceLinkChip
												href={openreviewUrl}
												label={t("paperInfo.openreview")}
												icon={<OpenReviewIcon className="size-3.5 shrink-0" />}
											/>
										) : null}
									</div>
								) : null}
							</div>
							{canEditMeta ? (
								<div className="px-3 pt-2">
									<Button
										type="button"
										variant="outline"
										size="sm"
										className="w-full justify-center gap-1.5 text-xs"
										onClick={() => setEditMetaDraft(meta)}
									>
										<Pencil className="size-3.5 shrink-0" aria-hidden />
										<span className="truncate">
											{t("paperInfo.editMeta.title")}
										</span>
									</Button>
								</div>
							) : null}
						</div>
					)}
				</CollapsibleContent>
			</Collapsible>
		</div>
	);
}
