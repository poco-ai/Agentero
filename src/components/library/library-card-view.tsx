import {
	Check,
	Ellipsis,
	FileText,
	FolderOpen,
	MessageSquarePlus,
	Pencil,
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
import { useInView } from "@/hooks/use-in-view";
import { cn } from "@/lib/core/utils";
import type { PaperLibraryRow, PaperMetadata } from "@/lib/paper";
import {
	type PaperReadingProgress,
	readingFraction,
	readingState,
} from "@/lib/paper/reading-progress";
import { loadLibraryThumbnail } from "@/lib/pdf/library-thumbnail";
import { notifyError } from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { revealInFileManager, revealInOsLabelKey } from "@/lib/vault/reveal";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { broadcastAgentAttachContext } from "@/lib/workspace/agent/context-attach";

const gridClass =
	"grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-4 gap-y-5";
const cardClass =
	"block w-full min-w-0 cursor-pointer select-none rounded-xl text-left outline-none active:scale-[0.985] focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-safe:transition-transform motion-safe:duration-(--motion-duration-micro) motion-safe:ease-(--motion-ease-out)";
const cardSurfaceClass = "group relative isolate min-w-0";
const cardIconClass =
	"cursor-pointer rounded-full border-0 bg-popover/90 text-popover-foreground shadow-raised backdrop-blur-md hover:bg-popover focus-visible:ring-2 focus-visible:ring-ring/45 motion-reduce:transition-none";
const cardControlClass = cn(
	cardIconClass,
	"absolute top-2 z-10 [@media(hover:hover)]:pointer-events-none [@media(hover:hover)]:opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 aria-checked:pointer-events-auto aria-checked:opacity-100",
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

function CoverFrame({
	children,
}: {
	children: (inView: boolean) => ReactNode;
}) {
	const ref = useRef<HTMLSpanElement>(null);
	const inView = useInView(ref, { rootMargin: "160px 0px", keepAlive: false });
	return (
		<span
			ref={ref}
			aria-hidden
			className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-xl bg-muted/40 group-hover:shadow-raised motion-safe:transition-shadow motion-safe:duration-(--motion-duration-fast) motion-safe:ease-(--motion-ease-out)"
		>
			{children(inView)}
		</span>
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
				onClick={onToggle}
			>
				<CardSelectionMark selected={selected} />
			</Button>
			<CardActions title={title}>{children}</CardActions>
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
	drag?: LibraryCardDrag;
	onSelect: SelectCard;
	onToggleFinished?: (paper: PaperLibraryRow, finished: boolean) => void;
	onPaperClick: (
		event: MouseEvent<HTMLButtonElement>,
		paper: PaperMetadata,
	) => void;
}) {
	const { t } = useTranslation("sidebar");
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
			className={cn(
				cardSurfaceClass,
				"before:pointer-events-none before:absolute before:-inset-1.5 before:-z-1 before:rounded-2xl data-selected:before:bg-primary/15 motion-safe:before:transition-colors motion-safe:before:duration-(--motion-duration-fast)",
				drag && "cursor-grab active:cursor-grabbing",
			)}
			data-library-card
			data-selected={selected || undefined}
			data-library-paper
			data-library-paper-title={title}
			data-index={index}
			draggable={drag ? true : undefined}
			onDragStart={
				drag ? (event) => drag.onPaperDragStart(row, event) : undefined
			}
			onDragEnd={drag?.onPaperDragEnd}
		>
			<button
				type="button"
				className={cardClass}
				onClick={(event) => onPaperClick(event, paper)}
			>
				<CoverFrame>
					{(inView) =>
						inView && path ? (
							<PdfThumbnail
								key={paper.updated_at}
								path={path}
								className="inset-0 size-full"
								fallback={fallback}
							/>
						) : (
							fallback
						)
					}
				</CoverFrame>
				<PaperTitle
					text={title}
					className={cn(cardTitleClass, "line-clamp-2")}
				/>
			</button>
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
			<CardControls
				title={title}
				selected={selected}
				onToggle={(event) =>
					onSelect(paperSelectionKey(paper), { shift: event.shiftKey })
				}
			>
				<LibraryPaperMenuItems row={row} mode="dropdown" />
			</CardControls>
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
	drag?: LibraryCardDrag;
	onSelect: SelectCard;
	onToggleFinished?: (paper: PaperLibraryRow, finished: boolean) => void;
	onNavigateFolder?: (path: string) => void;
	onRenameFolder?: (absPath: string, name: string) => void;
	onDeleteFolder?: (absPath: string) => void;
	onPaperClick: (
		event: MouseEvent<HTMLButtonElement>,
		paper: PaperMetadata,
	) => void;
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
					<ul className={gridClass}>
						{rows.map((row, index) => (
							<PaperCard
								key={paperSelectionKey(row.paper)}
								row={row}
								index={index}
								vaultPath={localVaultPath}
								selected={selectedKeys.has(paperSelectionKey(row.paper))}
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
