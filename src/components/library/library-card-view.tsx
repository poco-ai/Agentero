import {
	Check,
	ChevronDown,
	Ellipsis,
	FileText,
	FolderOpen,
	MessageSquarePlus,
	Pencil,
	RotateCw,
	Trash2,
} from "lucide-react";
import {
	type MouseEvent,
	memo,
	type ReactNode,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { LibraryCardDrag } from "@/components/library/hooks/use-library-card-drag";
import type { LibraryFolder } from "@/components/library/library-folders";
import { LibraryPaperMenuItems } from "@/components/library/library-row-menu";
import {
	addedDate,
	type PaperRow,
	propertyLabel,
} from "@/components/library/library-row-utils";
import {
	folderSelectionKey,
	paperSelectionKey,
} from "@/components/library/library-selection";
import { SelectCell } from "@/components/library/select-cell";
import { TextCellEditor } from "@/components/library/text-cell";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useCustomProperties } from "@/hooks/use-app-stores";
import { useInView } from "@/hooks/use-in-view";
import { vaultPathKey } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import type { PaperMetadata } from "@/lib/paper";
import { propertyType } from "@/lib/paper/custom-properties-store";
import { extractPaperRemark } from "@/lib/paper/library-store";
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
	"grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-4 gap-y-5";
const cardSurfaceClass = "group relative isolate min-w-0";
const cardIconClass =
	"cursor-pointer rounded-full border-border/60 bg-popover text-popover-foreground shadow-raised hover:bg-accent focus-visible:border-ring motion-reduce:transition-none";
const cardControlClass = cn(
	cardIconClass,
	"absolute top-2 z-10 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 aria-checked:pointer-events-auto aria-checked:opacity-100",
);
const selectedControlClass =
	"border-primary bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground";
const folderPocketClass =
	"absolute inset-x-0 bottom-0 h-(--folder-pocket-height) rounded-xl";
const folderControlVisibilityClass =
	"[@media(hover:hover)]:opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 data-[state=open]:opacity-100";
const cardTitleClass = "mt-2 text-sm font-medium leading-5";
const cardCaptionClass = "mt-0.5 block text-muted-foreground text-xs";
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

function CoverFrame({
	children,
	flipped,
	backValue,
	fieldId,
}: {
	children: ReactNode;
	flipped: boolean;
	backValue: ReactNode;
	fieldId?: string;
}) {
	return (
		<div className="relative aspect-[4/3] w-full [perspective:1000px]">
			<div
				className={cn(
					"relative size-full transform-3d motion-safe:transition-transform motion-safe:duration-[420ms] motion-safe:ease-[cubic-bezier(.38,0,.22,1)] rounded-xl",
					flipped && "rotate-y-180",
				)}
				onTransitionStart={(e) => {
					if (
						e.target === e.currentTarget &&
						e.propertyName === "transform" &&
						!window.matchMedia("(prefers-reduced-motion: reduce)").matches
					) {
						e.currentTarget.animate(
							[
								{
									offset: 0.4,
									scale: "0.96",
									translate: "0 -3px",
									boxShadow: "0 8px 16px rgb(0 0 0 / 0.12)",
								},
							],
							{ duration: 420, easing: "ease-in-out" },
						);
					}
				}}
			>
				<div
					aria-hidden
					className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-xl bg-muted/40 backface-hidden group-hover:shadow-raised"
				>
					{children}
					<span className="pointer-events-none absolute inset-0 rounded-[inherit] ring-1 ring-border/70 ring-inset" />
				</div>
				{backValue && (
					<div
						data-card-back
						inert={!flipped}
						className="absolute inset-0 flex rotate-y-180 flex-col rounded-xl border bg-card text-card-foreground backface-hidden"
					>
						<div
							key={fieldId}
							data-card-back-scroll
							tabIndex={flipped ? 0 : -1}
							className="agentero-scroll mt-11 min-h-0 flex-1 cursor-text overflow-y-auto overscroll-contain px-3 pb-2 text-xs leading-relaxed whitespace-pre-wrap break-words select-text motion-safe:animate-in motion-safe:fade-in motion-safe:duration-150"
						>
							{backValue}
						</div>
					</div>
				)}
			</div>
		</div>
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
			className="pointer-events-none absolute inset-0 text-(--folder-fill) peer-hover/open:text-[color-mix(in_oklab,var(--folder-fill),var(--foreground)_6%)] peer-focus-visible/open:text-[color-mix(in_oklab,var(--folder-fill),var(--foreground)_12%)] motion-safe:transition-colors motion-safe:duration-(--motion-duration-fast)"
		>
			<span className="absolute inset-x-0 top-3 bottom-0 rounded-xl bg-current" />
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
									"absolute aspect-[3/4] w-3/4 overflow-hidden rounded-lg bg-card shadow-raised ring-1 ring-border/60 last:[--folder-paper-y:-0.4375rem] motion-safe:transform-[translate(0px,0px)] motion-safe:transition-[transform] motion-safe:duration-320 motion-safe:ease-[cubic-bezier(0.42,0,0.58,1)] motion-safe:group-hover:transform-[translate(var(--folder-paper-x,0px),var(--folder-paper-y,-0.25rem))] motion-safe:group-data-[drop-active]:transform-[translate(var(--folder-paper-x,0px),var(--folder-paper-y,-0.25rem))]",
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
					"bg-linear-to-b from-(--folder-pocket-fill)/55 to-(--folder-pocket-fill)/95 to-70% shadow-raised ring-1 ring-border/70 ring-inset [--folder-pocket-fill:color-mix(in_oklab,var(--folder-fill),white_40%)] dark:[--folder-pocket-fill:color-mix(in_oklab,var(--folder-fill),var(--foreground)_6%)]",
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
	children,
}: {
	title: string;
	folder?: boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation("sidebar");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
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
			>
				{children}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function CardControls({
	title,
	selected,
	onToggle,
	children,
}: {
	title: string;
	selected: boolean;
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
					"left-2 border",
					selected && selectedControlClass,
				)}
				aria-label={t(
					selected
						? "papersLibrary.selection.deselectItem"
						: "papersLibrary.selection.selectRow",
					{ title },
				)}
				aria-checked={selected}
				onClick={onToggle}
			>
				<CardSelectionMark selected={selected} />
			</Button>
			<CardActions title={title}>{children}</CardActions>
		</>
	);
}

const segmentClass = "rounded-none border-0 px-1.5";

function useCardFields(vaultPath: string | null) {
	const properties = useCustomProperties();
	const key =
		STORAGE_KEYS.libraryCardBackFieldPrefix + vaultPathKey(vaultPath ?? "");
	const [id, setId] = useState(() => readJsonStorage(key, ""));
	useEffect(() => setId(readJsonStorage(key, "")), [key]);
	const property = properties.find((p) => p.id === id);
	return useMemo(
		() => ({
			properties,
			property,
			select(next: string) {
				setId(next);
				writeJsonStorage(key, next);
			},
		}),
		[properties, property, key],
	);
}
type CardFields = ReturnType<typeof useCardFields>;

function FieldMenu({ fields }: { fields: CardFields }) {
	const { t } = useTranslation("sidebar");
	const label = t("papersLibrary.cardBackField");
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					className={segmentClass}
					title={label}
					aria-label={label}
				>
					<ChevronDown className="size-3.5" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="center"
				className="max-h-64 w-max max-w-64 overflow-y-auto"
			>
				<DropdownMenuLabel>{label}</DropdownMenuLabel>
				<DropdownMenuRadioGroup
					value={fields.property?.id ?? ""}
					onValueChange={fields.select}
				>
					<DropdownMenuRadioItem value="">
						{t("papersLibrary.colRemark")}
					</DropdownMenuRadioItem>
					{fields.properties.map((p) => (
						<DropdownMenuRadioItem key={p.id} value={p.id}>
							<span className="truncate">{p.name}</span>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

const PaperCard = memo(function PaperCard({
	row,
	index,
	vaultPath,
	selected,
	dateFormat,
	showBacks,
	fields,
	drag,
	onSelect,
	onPaperClick,
}: {
	row: PaperRow;
	index: number;
	vaultPath: string | null;
	selected: boolean;
	dateFormat: Intl.DateTimeFormat;
	fields: CardFields;
	showBacks: boolean;
	drag?: LibraryCardDrag;
	onSelect: SelectCard;
	onPaperClick: (
		event: MouseEvent<HTMLButtonElement>,
		paper: PaperMetadata,
	) => void;
}) {
	const { t } = useTranslation(["sidebar", "common"]);
	const paper = row.paper;
	const title = paper.title?.trim() || paper.id;
	const date = addedDate(paper.added_at);
	const path =
		vaultPath && paper.path && paper.has_pdf !== false
			? joinVaultPath(vaultPath, paper.path)
			: null;
	const ref = useRef<HTMLLIElement>(null);
	const inView = useInView(ref, { rootMargin: "160px 0px", keepAlive: false });
	const backProp = fields.property;
	const backLabel = backProp ? backProp.name : t("papersLibrary.colRemark");
	// A manual flip lasts until the next group action matches it.
	const [override, setOverride] = useState<boolean>();
	if (override === showBacks) setOverride(undefined);
	const [editingField, setEditingField] = useState<string | null>(null);
	const field = backProp?.id ?? "";
	const editing = editingField === field;
	if (editingField !== null && !editing) setEditingField(null);
	const select = backProp && propertyType(backProp) === "select";

	// Keep focused controls and editors mounted even when scrolled out of view.
	const [focused, setFocused] = useState(false);
	const mounted = inView || editing || focused;
	const backValue = !mounted
		? ""
		: backProp
			? propertyLabel(paper, backProp)
			: extractPaperRemark(paper.extra);
	const flipped = mounted && (override ?? showBacks);
	const cardDrag = flipped ? undefined : drag;
	const editButton =
		flipped && vaultPath && paper.path ? (
			<Button
				type="button"
				variant="ghost"
				size="icon-sm"
				className={segmentClass}
				title={t("common:edit")}
				aria-label={t("common:edit")}
				onClick={select ? undefined : () => setEditingField(field)}
			>
				<Pencil className="size-3.5" />
			</Button>
		) : null;
	const flipLabel = t(
		flipped ? "papersLibrary.cardShowFront" : "papersLibrary.cardShowBack",
		{ field: backLabel },
	);
	const fallback = <FileText className="size-8 text-muted-foreground/65" />;
	return (
		<li
			ref={ref}
			onFocus={() => setFocused(true)}
			onBlur={() => setFocused(false)}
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
				<>
					<div
						className={cn(
							flipped
								? cn(cardIconClass, "absolute top-2 z-10")
								: cardControlClass,
							"left-1/2 flex w-max max-w-[calc(100%-5.5rem)] -translate-x-1/2 divide-x overflow-hidden border has-data-[state=open]:pointer-events-auto has-data-[state=open]:opacity-100",
						)}
					>
						<Button
							type="button"
							variant="ghost"
							size="sm"
							data-card-flip
							aria-label={flipLabel}
							title={flipLabel}
							aria-pressed={flipped}
							className={cn(segmentClass, "min-w-0 shrink pl-2")}
							onClick={() => setOverride(!flipped)}
						>
							<RotateCw
								aria-hidden
								className={cn(
									"motion-safe:transition-transform motion-safe:duration-[420ms]",
									flipped && "rotate-180",
								)}
							/>
							<span className="truncate">{backLabel}</span>
						</Button>
						{fields.properties.length > 0 && <FieldMenu fields={fields} />}
						{editButton &&
							(select ? (
								<SelectCell
									paperPath={paper.path}
									property={backProp}
									selectedOptionId={paper.custom_props?.[backProp.id]}
									trigger={editButton}
								/>
							) : (
								editButton
							))}
					</div>
					<CoverFrame
						flipped={flipped}
						fieldId={backProp?.id}
						backValue={
							editing ? (
								<TextCellEditor
									paperPath={paper.path}
									property={backProp ?? null}
									value={backValue}
									multiline={!!backProp}
									onClose={() => setEditingField(null)}
								/>
							) : (
								backValue || "—"
							)
						}
					>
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
					</CoverFrame>
				</>
			) : (
				<div
					aria-hidden
					className="aspect-[4/3] w-full rounded-xl bg-muted/40"
				/>
			)}
			{/* Extend the title button over the front only. The back owns scrolling and text selection. */}
			<button
				type="button"
				data-hint
				data-hint-priority="1"
				className={cn(
					"block w-full min-w-0 cursor-pointer select-none rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
					!flipped &&
						"before:absolute before:inset-0 before:z-1 before:rounded-xl",
				)}
				onClick={(event) => onPaperClick(event, paper)}
			>
				<PaperTitle
					text={title}
					className={cn(cardTitleClass, "line-clamp-2")}
				/>
				{date ? (
					<time dateTime={date.toISOString()} className={cardCaptionClass}>
						{t("papersLibrary.addedOn", { date: dateFormat.format(date) })}
					</time>
				) : null}
			</button>
			{mounted && (
				<CardControls
					title={title}
					selected={selected}
					onToggle={(event) =>
						onSelect(paperSelectionKey(paper), { shift: event.shiftKey })
					}
				>
					<LibraryPaperMenuItems row={row} mode="dropdown" />
				</CardControls>
			)}
		</li>
	);
});

export function LibraryCardView({
	folders,
	rows,
	vaultPath,
	visible,
	selectedKeys,
	showBacks = false,
	drag,
	onSelect,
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
	showBacks?: boolean;
	drag?: LibraryCardDrag;
	onSelect: SelectCard;
	onNavigateFolder?: (path: string) => void;
	onRenameFolder?: (absPath: string, name: string) => void;
	onDeleteFolder?: (absPath: string) => void;
	onPaperClick: (
		event: MouseEvent<HTMLButtonElement>,
		paper: PaperMetadata,
	) => void;
}) {
	const { t, i18n } = useTranslation("sidebar");
	const fields = useCardFields(vaultPath);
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
						{folders.map(({ name, path, paperCount, previews }, index) => {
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
										"aspect-square min-h-36 self-start rounded-xl md:aspect-[10/11] [--folder-fill:var(--muted)] [--folder-pocket-height:3.875rem] data-selected:[--folder-fill:color-mix(in_oklab,var(--muted),var(--primary)_16%)] data-[drop-active]:[--folder-fill:color-mix(in_oklab,var(--muted),var(--primary)_28%)]",
									)}
									data-library-card
									data-selected={selected || undefined}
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
											"pointer-events-none flex select-none items-end justify-between gap-2 py-3 pr-[2.9375rem] pl-3 text-left peer-hover:bg-foreground/4 peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-inset",
										)}
									>
										<span className="min-w-0">
											<span
												id={nameId}
												className="block truncate text-sm font-medium leading-5"
											>
												{name}
											</span>
											<span id={countId} className={cardCaptionClass}>
												{t("papersLibrary.folderPaperCount", {
													count: paperCount,
												})}
											</span>
										</span>
										<span
											className={cn(
												"flex size-7 shrink-0 items-center justify-center rounded-full border border-border/60 bg-popover text-popover-foreground shadow-raised",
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
					<ul className={gridClass}>
						{rows.map((row, index) => (
							<PaperCard
								key={`${vaultPath}:${paperSelectionKey(row.paper)}`}
								row={row}
								index={index}
								vaultPath={localVaultPath}
								selected={selectedKeys.has(paperSelectionKey(row.paper))}
								fields={fields}
								showBacks={showBacks}
								drag={drag}
								onSelect={onSelect}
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
