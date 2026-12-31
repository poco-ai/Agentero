import {
	Check,
	Ellipsis,
	FileText,
	FolderOpen,
	GripVertical,
	MessageSquarePlus,
	Pencil,
	RotateCw,
	SlidersHorizontal,
	Trash2,
} from "lucide-react";
import {
	type FocusEvent,
	type MouseEvent,
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { CardBackInspector } from "@/components/library/card-back-inspector";
import type { LibraryCardDrag } from "@/components/library/hooks/use-library-card-drag";
import type { LibraryFolder } from "@/components/library/library-folders";
import { LibraryReviewBadge } from "@/components/library/library-openreview";
import { LibraryPaperMenuItems } from "@/components/library/library-row-menu";
import {
	addedDate,
	type PaperRow,
} from "@/components/library/library-row-utils";
import {
	folderSelectionKey,
	paperSelectionKey,
} from "@/components/library/library-selection";
import { ReadingStatusIcon } from "@/components/library/reading-status-icon";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { useCustomProperties } from "@/hooks/use-app-stores";
import { useInView } from "@/hooks/use-in-view";
import { vaultPathKey } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import type { PaperLibraryRow, PaperMetadata } from "@/lib/paper";
import {
	type CustomProperty,
	customPropertiesStore,
} from "@/lib/paper/custom-properties-store";
import {
	type PaperReadingProgress,
	readingFraction,
	readingState,
} from "@/lib/paper/reading-progress";
import { loadLibraryThumbnail } from "@/lib/pdf/library-thumbnail";
import { notifyError } from "@/lib/platform/notify";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { revealInFileManager, revealInOsLabelKey } from "@/lib/vault/reveal";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { broadcastAgentAttachContext } from "@/lib/workspace/agent/context-attach";

const gridClass =
	"grid grid-cols-[repeat(auto-fill,minmax(min(100%,var(--card-min,13rem)),1fr))] gap-x-4 gap-y-5";
const cardClass =
	"block w-full min-w-0 cursor-pointer select-none rounded-xl text-left outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-safe:transition-transform motion-safe:duration-(--motion-duration-micro) motion-safe:ease-(--motion-ease-out)";
const cardSurfaceClass = "group relative isolate min-w-0";
const cardIconClass =
	"cursor-pointer rounded-full border-0 bg-popover/90 text-popover-foreground shadow-raised backdrop-blur-md hover:bg-popover focus-visible:ring-2 focus-visible:ring-ring/45 motion-reduce:transition-none";
const cardControlClass = cn(
	cardIconClass,
	"absolute top-2 z-10 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 aria-checked:pointer-events-auto aria-checked:opacity-100",
);
const flipButtonBaseClass = cn(
	cardIconClass,
	"absolute right-2.5 bottom-2.5 z-10 flex size-8 items-center justify-center transition-all duration-200 hover:scale-105 active:scale-95 after:absolute after:-inset-1.5 after:rounded-full after:content-['']",
);
const selectedControlClass =
	"bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground";
const folderPocketClass =
	"absolute inset-x-0 bottom-0 h-(--folder-pocket-height) rounded-xl";
const folderControlVisibilityClass =
	"[@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 data-[state=open]:opacity-100";
const cardTitleClass = "mt-2 text-sm font-medium leading-5";
const cardCaptionClass = "block text-muted-foreground text-xs";
const sectionHeadingClass = "mb-2 text-muted-foreground text-xs font-medium";
const folderStackLayouts = [
	[],
	["top-[16%] left-[13%]"],
	[
		"top-[13%] left-[15%] rotate-5 [--folder-paper-x:0.3125rem]",
		"top-[17%] left-[12%] [--folder-paper-x:-0.1875rem]",
	],
	[
		"top-[13%] left-[9%] -rotate-5 [--folder-paper-x:-0.375rem]",
		"top-[14%] left-[16%] rotate-5 [--folder-paper-x:0.375rem]",
		"top-[18%] left-[12%]",
	],
];

function readStoredIds(key: string): string[] {
	const raw = readJsonStorage<unknown>(key, []);
	if (!Array.isArray(raw)) return [];
	return raw.filter((item): item is string => typeof item === "string");
}

/**
 * Per-vault multi-column selection for card backs.
 * Defaults to closed (`[]`) so cards keep their original look until enabled.
 */
export function useCardBackFields(vaultPath: string | null) {
	const properties = useCustomProperties();
	const loading = useStore(customPropertiesStore, (s) => s.loading);
	const loadedVault = useStore(customPropertiesStore, (s) => s.loadedVault);
	const storageKey =
		STORAGE_KEYS.libraryCardBackFieldsPrefix + vaultPathKey(vaultPath ?? "");

	const [storedIds, setStoredIds] = useState<string[]>(() =>
		readStoredIds(storageKey),
	);

	// Read the new vault's selection before pruning so a switch cannot overwrite it.
	useEffect(() => {
		const ids = readStoredIds(storageKey);
		if (loading || !vaultPath || loadedVault !== vaultPath) {
			setStoredIds(ids);
			return;
		}
		const valid = new Set(properties.map((p) => p.id));
		const next = ids.filter((id) => valid.has(id));
		setStoredIds(next);
		if (next.length !== ids.length) writeJsonStorage(storageKey, next);
	}, [loading, loadedVault, vaultPath, properties, storageKey]);

	const selectedIdSet = useMemo(() => new Set(storedIds), [storedIds]);
	const selectedProperties = useMemo(() => {
		const byId = new Map(properties.map((p) => [p.id, p]));
		return Array.from(selectedIdSet).flatMap((id) => byId.get(id) ?? []);
	}, [properties, selectedIdSet]);
	const ordered = useMemo(
		() => [
			...selectedProperties,
			...properties.filter((p) => !selectedIdSet.has(p.id)),
		],
		[properties, selectedProperties, selectedIdSet],
	);

	const updateIds = useCallback(
		(next: string[]) => {
			setStoredIds(next);
			writeJsonStorage(storageKey, next);
		},
		[storageKey],
	);

	const toggle = useCallback(
		(id: string) => {
			updateIds(
				selectedIdSet.has(id)
					? storedIds.filter((item) => item !== id)
					: [...storedIds, id],
			);
		},
		[selectedIdSet, storedIds, updateIds],
	);

	const selectAll = useCallback(() => {
		updateIds(ordered.map((p) => p.id));
	}, [ordered, updateIds]);

	const move = useCallback(
		(from: number, to: number) => {
			const ids = selectedProperties.map((p) => p.id);
			if (from === to || !ids[from] || !ids[to]) return;
			const [id] = ids.splice(from, 1);
			ids.splice(to, 0, id);
			updateIds(ids);
		},
		[selectedProperties, updateIds],
	);

	const clear = useCallback(() => {
		updateIds([]);
	}, [updateIds]);

	return useMemo(
		() => ({
			properties: ordered,
			move,
			selectedProperties,
			hasAvailable: ordered.length > 0,
			enabled: selectedProperties.length > 0,
			toggle,
			selectAll,
			clear,
		}),
		[ordered, move, selectedProperties, toggle, selectAll, clear],
	);
}

export type CardBackFields = ReturnType<typeof useCardBackFields>;

/** Toolbar multi-column popover configurator for card backs. */
export function CardFieldsConfigurator({ fields }: { fields: CardBackFields }) {
	const { t } = useTranslation("sidebar");
	const total = fields.properties.length;
	const selected = fields.selectedProperties.length;
	const [dragIndex, setDragIndex] = useState<number | null>(null);
	const [overIndex, setOverIndex] = useState<number | null>(null);
	const allSelected = total > 0 && selected === total;

	if (total === 0) return null;

	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="xs"
					data-card-fields-trigger
					aria-label={t("papersLibrary.cardFields")}
					className={cn(
						"gap-1.5",
						selected > 0
							? "bg-accent/70 text-foreground hover:bg-accent"
							: "text-muted-foreground",
					)}
				>
					<SlidersHorizontal className="size-3.5" aria-hidden />
					<span>
						{selected > 0
							? t("papersLibrary.cardFieldsCount", { selected, total })
							: t("papersLibrary.cardFields")}
					</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-56 rounded-2xl p-2 shadow-xl">
				<div className="mb-1.5 flex items-center justify-between gap-2 whitespace-nowrap px-1.5 pt-0.5">
					<span className="font-medium text-[11px] text-muted-foreground">
						{t("papersLibrary.cardFieldsHeading")}
					</span>
					<div className="flex items-center gap-2 text-[11px]">
						<button
							type="button"
							disabled={allSelected}
							onClick={fields.selectAll}
							className="text-primary hover:underline disabled:cursor-default disabled:opacity-40 disabled:no-underline"
						>
							{t("papersLibrary.cardFieldsSelectAll")}
						</button>
						<button
							type="button"
							disabled={selected === 0}
							onClick={fields.clear}
							className="text-muted-foreground hover:text-foreground disabled:cursor-default disabled:opacity-40"
						>
							{t("papersLibrary.cardFieldsClear")}
						</button>
					</div>
				</div>
				<div className="agentero-scroll max-h-60 space-y-0.5 overflow-y-auto">
					{fields.properties.map((prop, index) => {
						const checked = index < selected;
						const movable = checked && selected > 1;
						return (
							<button
								key={prop.id}
								type="button"
								data-card-field-option
								aria-pressed={checked}
								draggable={movable}
								onDragStart={(e) => {
									setDragIndex(index);
									setOverIndex(null);
									e.dataTransfer.effectAllowed = "move";
									e.dataTransfer.setData("text/plain", prop.id);
								}}
								onDragOver={(e) => {
									if (!movable || dragIndex === null) return;
									e.preventDefault();
									setOverIndex(index);
								}}
								onDrop={(e) => {
									if (!movable || dragIndex === null) return;
									e.preventDefault();
									fields.move(dragIndex, index);
									setDragIndex(null);
								}}
								onDragEnd={() => setDragIndex(null)}
								aria-keyshortcuts={
									movable ? "Alt+ArrowUp Alt+ArrowDown" : undefined
								}
								onKeyDown={(e) => {
									if (
										!movable ||
										!e.altKey ||
										!["ArrowUp", "ArrowDown"].includes(e.key)
									)
										return;
									e.preventDefault();
									fields.move(index, index + (e.key === "ArrowUp" ? -1 : 1));
								}}
								onClick={() => fields.toggle(prop.id)}
								className={cn(
									"flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-[13px] transition-colors hover:bg-accent",
									dragIndex === index && "opacity-50",
									dragIndex !== null &&
										overIndex === index &&
										dragIndex !== index &&
										(dragIndex < index
											? "shadow-[inset_0_-2px_var(--primary)]"
											: "shadow-[inset_0_2px_var(--primary)]"),
								)}
							>
								{movable && (
									<GripVertical
										aria-hidden
										className="size-3.5 shrink-0 cursor-grab text-muted-foreground"
									/>
								)}
								<span className="min-w-0 flex-1 truncate">{prop.name}</span>
								<span
									className={cn(
										"flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
										checked
											? "border-primary bg-primary text-primary-foreground"
											: "border-muted-foreground/40",
									)}
								>
									{checked ? <Check className="size-2.5 stroke-[3]" /> : null}
								</span>
							</button>
						);
					})}
				</div>
			</PopoverContent>
		</Popover>
	);
}

function PdfThumbnail({
	path,
	className,
	fallback = null,
}: {
	path: string;
	className: string;
	fallback?: ReactNode;
}) {
	const [url, setUrl] = useState<string | null>(null);
	useEffect(() => {
		setUrl(null);
		const controller = new AbortController();
		let objectUrl: string | null = null;
		void loadLibraryThumbnail(path, controller.signal).then((cover) => {
			if (!cover || controller.signal.aborted) return;
			objectUrl = URL.createObjectURL(cover);
			setUrl(objectUrl);
		});
		return () => {
			controller.abort();
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		};
	}, [path]);

	return url ? (
		<img
			src={url}
			alt=""
			draggable={false}
			className={cn(
				"pointer-events-none absolute bg-white object-cover object-top",
				className,
			)}
		/>
	) : (
		fallback
	);
}

function FolderArtwork({
	previews,
	vaultPath,
	dropEnabled,
}: {
	previews: LibraryFolder["previews"];
	vaultPath: string | null;
	dropEnabled: boolean;
}) {
	const ref = useRef<HTMLSpanElement>(null);
	const inView = useInView(ref, { rootMargin: "160px 0px", keepAlive: false });
	return (
		<div
			aria-hidden
			className="pointer-events-none absolute inset-0 text-(--folder-fill) motion-safe:transition-colors motion-safe:duration-(--motion-duration-fast)"
		>
			<span className="absolute inset-x-0 top-3 bottom-0 rounded-xl bg-current group-hover:shadow-raised motion-safe:transition-shadow motion-safe:duration-(--motion-duration-fast)" />
			<span className="absolute top-0 left-0 h-6 w-[37%] rounded-tl-xl bg-current after:absolute after:inset-y-0 after:right-0 after:w-6 after:origin-top after:skew-x-[40deg] after:rounded-tr-md after:bg-current" />
			<span
				ref={ref}
				className="absolute inset-x-0 inset-y-1 overflow-hidden rounded-xl"
			>
				{vaultPath
					? previews.map(({ path, revision }, index) => (
							<span
								key={`${path}:${revision}`}
								className={cn(
									"absolute aspect-[3/4] w-3/4 overflow-hidden rounded-lg bg-card shadow-raised ring-1 ring-(--hairline-ring) last:[--folder-paper-y:-0.4375rem] motion-safe:transform-[translate(0px,0px)] motion-safe:transition-[transform] motion-safe:duration-320 motion-safe:ease-[cubic-bezier(0.42,0,0.58,1)] motion-safe:group-hover:transform-[translate(var(--folder-paper-x,0px),var(--folder-paper-y,-0.25rem))] motion-safe:group-data-[drop-active]:transform-[translate(var(--folder-paper-x,0px),var(--folder-paper-y,-0.25rem))]",
									folderStackLayouts[previews.length]?.[index],
								)}
							>
								{inView ? (
									<PdfThumbnail
										path={joinVaultPath(vaultPath, path)}
										className="inset-0 size-full"
									/>
								) : null}
							</span>
						))
					: null}
			</span>
			{dropEnabled ? (
				<div
					data-library-folder-preview-slot
					className="absolute inset-0 overflow-clip rounded-xl"
				/>
			) : null}
			<span
				className={cn(
					folderPocketClass,
					"bg-linear-to-b from-(--folder-pocket-fill)/55 to-(--folder-pocket-fill)/95 to-70% shadow-raised ring-1 ring-(--hairline-ring) ring-inset group-hover:ring-(--hairline-strong) [--folder-pocket-fill:color-mix(in_oklab,var(--folder-fill),white_40%)] dark:[--folder-pocket-fill:color-mix(in_oklab,var(--folder-fill),var(--foreground)_6%)] motion-safe:transition-shadow motion-safe:duration-(--motion-duration-fast)",
				)}
			/>
		</div>
	);
}

type SelectCard = (key: string, mods: { shift: boolean }) => void;

function CardSelectionMark({ selected }: { selected: boolean }) {
	return selected ? (
		<Check className="size-4" aria-hidden />
	) : (
		<span
			className="size-3.5 rounded-full border border-muted-foreground/65"
			aria-hidden
		/>
	);
}

function CardActions({
	title,
	folder = false,
	open,
	onOpenChange,
	children,
}: {
	title: string;
	folder?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation("sidebar");
	return (
		<DropdownMenu open={open} onOpenChange={onOpenChange}>
			<DropdownMenuTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					onClick={(e) => e.stopPropagation()}
					className={
						folder
							? cn(
									cardIconClass,
									folderControlVisibilityClass,
									"absolute right-3 bottom-3 z-20 [@media(hover:hover)]:pointer-events-none group-hover:pointer-events-auto group-has-[:focus-visible]:pointer-events-auto data-[state=open]:pointer-events-auto",
								)
							: cn(cardControlClass, "right-2")
					}
					aria-label={t("papersLibrary.cardActions", { title })}
				>
					<Ellipsis aria-hidden />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				side="bottom"
				align={folder ? "end" : "start"}
				className="w-52"
				onClick={(e) => e.stopPropagation()}
			>
				{children}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function CardControls({
	title,
	selected,
	menuOpen,
	onMenuOpenChange,
	onToggle,
	children,
}: {
	title: string;
	selected: boolean;
	menuOpen: boolean;
	onMenuOpenChange: (open: boolean) => void;
	onToggle: (event: MouseEvent<HTMLButtonElement>) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation("sidebar");
	return (
		<>
			<Button
				type="button"
				role="checkbox"
				variant="ghost"
				size="icon-sm"
				className={cn(
					cardControlClass,
					"left-2",
					selected && selectedControlClass,
				)}
				aria-label={t(
					selected
						? "papersLibrary.selection.deselectItem"
						: "papersLibrary.selection.selectRow",
					{ title },
				)}
				aria-checked={selected}
				onClick={(e) => {
					e.stopPropagation();
					onToggle(e);
				}}
			>
				<CardSelectionMark selected={selected} />
			</Button>
			<CardActions
				title={title}
				open={menuOpen}
				onOpenChange={onMenuOpenChange}
			>
				{children}
			</CardActions>
		</>
	);
}

const PaperCard = memo(function PaperCard({
	row,
	index,
	vaultPath,
	selected,
	progress,
	dateFormat,
	selectedProperties,
	showBacks,
	flipSeq,
	drag,
	onSelect,
	onToggleFinished,
	onPaperClick,
}: {
	row: PaperRow;
	index: number;
	vaultPath: string | null;
	selected: boolean;
	progress: PaperReadingProgress | undefined;
	dateFormat: Intl.DateTimeFormat;
	selectedProperties: CustomProperty[];
	showBacks: boolean;
	flipSeq: number;
	drag?: LibraryCardDrag;
	onSelect: SelectCard;
	onToggleFinished?: (paper: PaperLibraryRow, finished: boolean) => void;
	onPaperClick: (event: MouseEvent<HTMLElement>, paper: PaperMetadata) => void;
}) {
	const { t } = useTranslation(["sidebar", "common"]);
	const paper = row.paper;
	const title = paper.title?.trim() || paper.id;
	const date = addedDate(paper.added_at);
	const state = readingState(progress, paper.is_read);
	const fraction = readingFraction(progress, paper.is_read);
	const pages =
		state === "reading" && progress && progress.pageCount > 0
			? t("papersLibrary.progressPages", {
					read: Math.min(progress.furthestPage, progress.pageCount),
					total: progress.pageCount,
				})
			: null;
	const stateLabel = t(`papersLibrary.progressState.${state}`);
	const actionLabel = t(
		state === "read"
			? "papersLibrary.progressMarkUnread"
			: "papersLibrary.progressMarkRead",
	);
	const statusTone =
		state === "read"
			? "text-success-ink"
			: state === "reading"
				? "text-brand-ink"
				: "text-muted-foreground";
	const path =
		vaultPath && paper.path && paper.has_pdf !== false
			? joinVaultPath(vaultPath, paper.path)
			: null;
	const flipEnabled = selectedProperties.length > 0;
	const coverClass = cn(
		"aspect-[4/3]",
		flipEnabled ? "rounded-[18px]" : "rounded-xl",
	);

	const ref = useRef<HTMLLIElement>(null);
	const card3dRef = useRef<HTMLDivElement>(null);
	const flipLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const inView = useInView(ref, { rootMargin: "160px 0px", keepAlive: false });

	const groupKey = `${showBacks}:${flipSeq}`;
	const [override, setOverride] = useState<{
		key: string;
		value: boolean;
	} | null>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [focused, setFocused] = useState(false);

	useEffect(() => {
		return () => {
			if (flipLockTimerRef.current) clearTimeout(flipLockTimerRef.current);
		};
	}, []);

	const mounted = inView || focused || menuOpen;
	const manualFlip = override?.key === groupKey ? override.value : undefined;
	const flipped = flipEnabled && mounted && (manualFlip ?? showBacks);

	useEffect(() => {
		if (!flipEnabled) setOverride(null);
		if (flipped) setMenuOpen(false);
	}, [flipped, flipEnabled]);

	const handleFlipClick = (e: MouseEvent<HTMLButtonElement>) => {
		e.stopPropagation();
		setMenuOpen(false);
		// Lock hover micro-tilt via DOM attribute for zero extra React renders.
		const el = card3dRef.current;
		if (el) {
			el.dataset.flipping = "";
			if (flipLockTimerRef.current) clearTimeout(flipLockTimerRef.current);
			flipLockTimerRef.current = setTimeout(() => {
				delete el.dataset.flipping;
			}, 540);
		}
		setOverride({ key: groupKey, value: !flipped });
	};

	const handleBlur = (e: FocusEvent<HTMLLIElement>) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
			setFocused(false);
		}
	};

	const cardDrag = flipped ? undefined : drag;
	const fallback = <FileText className="size-8 text-muted-foreground/65" />;
	const statusContent = (
		<>
			<span className="inline-flex size-3.5 shrink-0 items-center justify-center [&>svg]:size-3.5">
				<ReadingStatusIcon state={state} fraction={fraction} />
			</span>
			<span className="truncate text-caption font-medium">{stateLabel}</span>
			{pages ? (
				<span className="shrink-0 text-micro text-muted-foreground tabular-nums">
					{pages}
				</span>
			) : null}
		</>
	);
	return (
		<li
			ref={ref}
			onFocus={() => setFocused(true)}
			onBlur={handleBlur}
			className={cn(
				cardSurfaceClass,
				"before:pointer-events-none before:absolute before:-inset-1.5 before:-z-1 before:rounded-2xl data-selected:before:bg-primary/15 motion-safe:before:transition-colors motion-safe:before:duration-(--motion-duration-fast)",
				cardDrag && "cursor-grab active:cursor-grabbing",
			)}
			data-library-card
			data-selected={selected || undefined}
			data-library-paper
			data-flipped={flipped || undefined}
			data-library-paper-title={title}
			data-index={index}
			draggable={cardDrag ? true : undefined}
			onDragStart={
				cardDrag ? (event) => cardDrag.onPaperDragStart(row, event) : undefined
			}
			onDragEnd={cardDrag?.onPaperDragEnd}
		>
			{mounted ? (
				<div className={cn("relative w-full [perspective:1200px]", coverClass)}>
					<div
						ref={card3dRef}
						data-menu-open={menuOpen ? "" : undefined}
						className={cn(
							"relative size-full rounded-[inherit] [transform-style:preserve-3d] motion-safe:transition-transform motion-safe:duration-[520ms] motion-safe:ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
							flipEnabled &&
								"motion-safe:[&:not([data-flipping]):not([data-menu-open]):has([data-flip-trigger]:hover)]:duration-300",
							flipped
								? "[transform:rotateY(180deg)] motion-safe:[&:not([data-flipping]):has([data-flip-trigger]:hover)]:[transform:rotateY(170deg)]"
								: flipEnabled &&
										"motion-safe:[&:not([data-flipping]):not([data-menu-open]):has([data-flip-trigger]:hover)]:[transform:rotateY(10deg)]",
						)}
					>
						{/* Front face: paper cover preview + corner controls */}
						<div
							data-card-front
							inert={flipped || undefined}
							aria-hidden={flipped}
							onClick={(event) => {
								if (menuOpen) {
									setMenuOpen(false);
									return;
								}
								onPaperClick(event, paper);
							}}
							className={cn(
								"absolute inset-0 cursor-pointer select-none rounded-[inherit] bg-muted/40 [backface-visibility:hidden] [-webkit-backface-visibility:hidden] [transform:translateZ(1px)] transition-shadow duration-200 group-hover:shadow-raised",
								flipEnabled && "shadow-[0_3px_12px_rgb(0_0_0/0.06)]",
								flipped && "pointer-events-none",
							)}
						>
							<div className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-[inherit]">
								{path ? (
									<PdfThumbnail
										key={paper.updated_at}
										path={path}
										className="inset-0 size-full"
										fallback={fallback}
									/>
								) : (
									fallback
								)}
							</div>
							<CardControls
								title={title}
								selected={selected}
								menuOpen={menuOpen}
								onMenuOpenChange={setMenuOpen}
								onToggle={(event) =>
									onSelect(paperSelectionKey(paper), {
										shift: event.shiftKey,
									})
								}
							>
								<LibraryPaperMenuItems row={row} mode="dropdown" />
							</CardControls>
							{flipEnabled ? (
								<button
									type="button"
									data-flip-trigger
									data-card-flip
									onClick={handleFlipClick}
									title={t("papersLibrary.cardShowBack")}
									aria-label={t("papersLibrary.cardShowBack")}
									aria-pressed={false}
									className={cn(
										flipButtonBaseClass,
										"opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
									)}
								>
									<RotateCw className="size-3.5" aria-hidden />
								</button>
							) : null}
						</div>

						{flipEnabled ? (
							<div
								data-card-back
								inert={!flipped || undefined}
								aria-hidden={!flipped}
								onClick={(e) => e.stopPropagation()}
								className={cn(
									"absolute inset-0 flex flex-col overflow-hidden rounded-[inherit] border border-border bg-card text-card-foreground shadow-raised inset-shadow-[0_1px_0_rgb(255_255_255/0.07)] transition-shadow group-hover:shadow-overlay [backface-visibility:hidden] [-webkit-backface-visibility:hidden] [transform:rotateY(180deg)_translateZ(1px)]",
									!flipped && "pointer-events-none",
								)}
							>
								<CardBackInspector
									paper={paper}
									selectedProperties={selectedProperties}
									flipped={flipped}
								/>
								<button
									type="button"
									data-flip-trigger
									data-card-flip
									onClick={handleFlipClick}
									title={t("papersLibrary.cardShowFront")}
									aria-label={t("papersLibrary.cardShowFront")}
									aria-pressed={true}
									className={cn(
										flipButtonBaseClass,
										"opacity-65 hover:opacity-100 focus-visible:opacity-100",
									)}
								>
									<RotateCw className="size-3.5 -scale-x-100" aria-hidden />
								</button>
							</div>
						) : null}
					</div>
				</div>
			) : (
				<div aria-hidden className={cn("w-full bg-muted/40", coverClass)} />
			)}
			<button
				type="button"
				className={cardClass}
				onClick={(event) => onPaperClick(event, paper)}
			>
				<PaperTitle
					text={title}
					className={cn(cardTitleClass, "line-clamp-2")}
				/>
			</button>
			<LibraryReviewBadge paper={paper} card />
			<div className="mt-1 flex min-w-0 items-center justify-between gap-2">
				{onToggleFinished ? (
					<button
						type="button"
						className={cn(
							"apple-press inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-full px-1.5 py-0.5 -ml-1.5 outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/45",
							statusTone,
						)}
						aria-label={`${actionLabel} · ${pages ? `${stateLabel} · ${pages}` : stateLabel}`}
						title={`${actionLabel} · ${pages ? `${stateLabel} · ${pages}` : stateLabel}`}
						onClick={(event) => {
							event.stopPropagation();
							onToggleFinished(paper, state !== "read");
						}}
					>
						{statusContent}
					</button>
				) : (
					<span
						className={cn("inline-flex min-w-0 items-center gap-1", statusTone)}
					>
						{statusContent}
					</span>
				)}
				{date ? (
					<time
						dateTime={date.toISOString()}
						className={cn(
							cardCaptionClass,
							"shrink-0 text-caption tabular-nums",
						)}
					>
						{dateFormat.format(date)}
					</time>
				) : null}
			</div>
		</li>
	);
});

export function LibraryCardView({
	folders,
	rows,
	vaultPath,
	visible,
	selectedKeys,
	progressByPath,
	selectedProperties = [],
	showBacks = false,
	flipSeq = 0,
	drag,
	onSelect,
	onToggleFinished,
	onNavigateFolder,
	onRenameFolder,
	onDeleteFolder,
	onPaperClick,
}: {
	folders: LibraryFolder[];
	rows: PaperRow[];
	vaultPath: string | null;
	visible: boolean;
	selectedKeys: ReadonlySet<string>;
	progressByPath?: ReadonlyMap<string, PaperReadingProgress>;
	selectedProperties?: CustomProperty[];
	showBacks?: boolean;
	flipSeq?: number;
	drag?: LibraryCardDrag;
	onSelect: SelectCard;
	onToggleFinished?: (paper: PaperLibraryRow, finished: boolean) => void;
	onNavigateFolder?: (path: string) => void;
	onRenameFolder?: (absPath: string, name: string) => void;
	onDeleteFolder?: (absPath: string) => void;
	onPaperClick: (event: MouseEvent<HTMLElement>, paper: PaperMetadata) => void;
}) {
	const { t, i18n } = useTranslation("sidebar");
	const folderLabelId = useId();
	const dateFormat = useMemo(
		() => new Intl.DateTimeFormat(i18n.language, { dateStyle: "medium" }),
		[i18n.language],
	);
	const localVaultPath =
		visible && vaultPath && !isRemoteVaultHandle(vaultPath) ? vaultPath : null;
	return (
		<div className="space-y-6 px-6 py-4 sm:px-7">
			{folders.length > 0 ? (
				<section aria-label={t("papersLibrary.folders")}>
					<h2 className={sectionHeadingClass}>{t("papersLibrary.folders")}</h2>
					<ul className={gridClass}>
						{folders.map((folder, index) => {
							const { name, path, paperCount, previews } = folder;
							const key = folderSelectionKey(path);
							const selected = selectedKeys.has(key);
							const absPath = vaultPath ? joinVaultPath(vaultPath, path) : null;
							const nameId = `${folderLabelId}-name-${index}`;
							const countId = `${folderLabelId}-count-${index}`;
							return (
								<li
									key={key}
									className={cn(
										cardSurfaceClass,
										"aspect-square min-h-36 self-start rounded-xl md:aspect-[10/11] [--folder-fill:var(--muted)] [--folder-pocket-height:3.875rem] active:scale-[0.985] data-selected:[--folder-fill:color-mix(in_oklab,var(--muted),var(--primary)_16%)] data-[drop-active]:[--folder-fill:color-mix(in_oklab,var(--muted),var(--foreground)_15%)] data-[drop-active]:ring-1 data-[drop-active]:ring-foreground/25 motion-safe:transition-transform motion-safe:duration-(--motion-duration-micro) motion-safe:ease-(--motion-ease-out)",
										drag && "cursor-grab active:cursor-grabbing",
									)}
									data-library-card
									data-selected={selected || undefined}
									draggable={drag ? true : undefined}
									onDragStart={
										drag
											? (event) => drag.onFolderDragStart(folder, event)
											: undefined
									}
									onDragEnd={drag?.onPaperDragEnd}
									{...drag?.dropTargetProps(path)}
								>
									<button
										type="button"
										title={name}
										aria-labelledby={nameId}
										aria-describedby={countId}
										className="peer/open absolute inset-x-0 top-0 bottom-(--folder-pocket-height) z-10 w-full cursor-pointer appearance-none bg-transparent outline-none"
										onClick={() => onNavigateFolder?.(path)}
									/>
									<FolderArtwork
										previews={previews}
										vaultPath={localVaultPath}
										dropEnabled={Boolean(drag)}
									/>
									<input
										type="checkbox"
										checked={selected}
										aria-label={t(
											selected
												? "papersLibrary.selection.deselectItem"
												: "papersLibrary.selection.selectRow",
											{ title: name },
										)}
										aria-describedby={countId}
										className={cn(
											folderPocketClass,
											"peer z-10 w-full cursor-pointer opacity-0",
										)}
										onChange={(event) =>
											onSelect(key, {
												shift:
													event.nativeEvent instanceof globalThis.MouseEvent &&
													event.nativeEvent.shiftKey,
											})
										}
									/>
									<span
										className={cn(
											folderPocketClass,
											"pointer-events-none flex select-none items-end justify-between gap-2 py-3 pr-[2.9375rem] pl-3 text-left peer-focus-visible:ring-2 peer-focus-visible:ring-ring/45 peer-focus-visible:ring-inset",
										)}
									>
										<span className="min-w-0">
											<span
												id={nameId}
												className="block truncate text-sm font-medium leading-5"
											>
												{name}
											</span>
											<span
												id={countId}
												className={cn(cardCaptionClass, "mt-0.5")}
											>
												{t("papersLibrary.folderPaperCount", {
													count: paperCount,
												})}
											</span>
										</span>
										<span
											className={cn(
												"flex size-7 shrink-0 items-center justify-center rounded-full bg-popover/90 text-popover-foreground shadow-raised backdrop-blur-md",
												folderControlVisibilityClass,
												"motion-safe:transition-opacity motion-safe:duration-(--motion-duration-fast)",
												selected && selectedControlClass,
											)}
										>
											<CardSelectionMark selected={selected} />
										</span>
									</span>
									<CardActions title={name} folder>
										<DropdownMenuItem onSelect={() => onNavigateFolder?.(path)}>
											<FolderOpen className="size-3.5" />
											{t("papersLibrary.rowOpen")}
										</DropdownMenuItem>
										{absPath ? (
											<>
												<DropdownMenuSeparator />
												<DropdownMenuItem
													onSelect={() => {
														broadcastAgentAttachContext([absPath]);
														presentAgentComposer();
													}}
												>
													<MessageSquarePlus className="size-3.5" />
													{t("fileTree.addToChat")}
												</DropdownMenuItem>
												{vaultPath && !isRemoteVaultHandle(vaultPath) ? (
													<DropdownMenuItem
														onSelect={() =>
															void revealInFileManager(absPath).catch(() =>
																notifyError(t("fileTree.revealFailed")),
															)
														}
													>
														<FolderOpen className="size-3.5" />
														{t(revealInOsLabelKey())}
													</DropdownMenuItem>
												) : null}
												{onRenameFolder || onDeleteFolder ? (
													<DropdownMenuSeparator />
												) : null}
												{onRenameFolder ? (
													<DropdownMenuItem
														onSelect={() => onRenameFolder(absPath, name)}
													>
														<Pencil className="size-3.5" />
														{t("fileTree.rename")}
													</DropdownMenuItem>
												) : null}
												{onDeleteFolder ? (
													<DropdownMenuItem
														variant="destructive"
														onSelect={() => onDeleteFolder(absPath)}
													>
														<Trash2 className="size-3.5" />
														{t("fileTree.delete")}
													</DropdownMenuItem>
												) : null}
											</>
										) : null}
									</CardActions>
								</li>
							);
						})}
					</ul>
				</section>
			) : null}
			{rows.length > 0 ? (
				<section aria-label={t("papersLibrary.papers")}>
					<h2 className={sectionHeadingClass}>{t("papersLibrary.papers")}</h2>
					<ul
						className={cn(
							gridClass,
							selectedProperties.length > 0 &&
								"[--card-min:20rem] gap-x-6 gap-y-8",
						)}
					>
						{rows.map((row, index) => (
							<PaperCard
								key={paperSelectionKey(row.paper)}
								row={row}
								index={index}
								vaultPath={localVaultPath}
								selected={selectedKeys.has(paperSelectionKey(row.paper))}
								selectedProperties={selectedProperties}
								showBacks={showBacks}
								flipSeq={flipSeq}
								progress={progressByPath?.get(row.paper.path ?? "")}
								drag={drag}
								onSelect={onSelect}
								onToggleFinished={onToggleFinished}
								dateFormat={dateFormat}
								onPaperClick={onPaperClick}
							/>
						))}
					</ul>
				</section>
			) : null}
		</div>
	);
}
