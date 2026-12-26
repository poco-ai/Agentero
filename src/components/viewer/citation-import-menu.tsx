import { Check, FolderPlus, LoaderCircle } from "lucide-react";
import {
	type DragEvent as ReactDragEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useId,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/core/utils";

const DEFAULT_WIDTH_REM = 28;
const MIN_WIDTH_REM = 16;
const COLLISION_PADDING_PX = 8;

type ResizeEdge = "left" | "right";

export function normalizeNewFolderInput(input: string): string {
	const trimmed = input
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	if (!trimmed) return "";
	if (trimmed === "papers" || trimmed.startsWith("papers/")) return trimmed;
	return `papers/${trimmed}`;
}

export function isValidPapersParentDir(path: string): boolean {
	if (!path) return false;
	if (path !== "papers" && !path.startsWith("papers/")) return false;
	return path
		.split("/")
		.every((segment) => segment && segment !== "." && segment !== "..");
}

/**
 * "Import into library" folder picker, shared by the References panel cards and
 * the PDF citation hover card: existing `papers/…` folders plus a new-folder
 * input; choosing either triggers the import.
 */
export function CitationImportPopover({
	citationId,
	folders,
	lastImportParentDir,
	importing,
	onImport,
	onOpenChange,
	children,
}: {
	citationId: string;
	folders: string[];
	lastImportParentDir: string;
	importing: boolean;
	onImport: (parentDir: string) => void;
	onOpenChange?: (open: boolean) => void;
	children: ReactNode;
}) {
	const { t } = useTranslation("viewer");
	const [open, setOpen] = useState(false);
	const [newFolder, setNewFolder] = useState("");
	const [width, setWidth] = useState(DEFAULT_WIDTH_REM);
	const [primaryEdge, setPrimaryEdge] = useState<ResizeEdge>("left");
	const [align, setAlign] = useState<"start" | "end">("end");
	const [alignOffset, setAlignOffset] = useState(0);
	const [draggingEdge, setDraggingEdge] = useState<ResizeEdge | null>(null);
	const titleId = useId();
	const triggerRef = useRef<HTMLButtonElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const dragRef = useRef<{
		edge: ResizeEdge;
		pointerId: number;
		x: number;
		widthPx: number;
		maxWidthPx: number;
	} | null>(null);
	const resizeLabel = t("references.resizeFolderPicker");
	const stopDragging = () => {
		dragRef.current = null;
		setDraggingEdge(null);
	};
	const anchorOppositeEdge = (edge: ResizeEdge) => {
		const content = contentRef.current;
		const trigger = triggerRef.current;
		if (!content || !trigger) return null;
		const root = content.ownerDocument.documentElement;
		const rem = Number.parseFloat(getComputedStyle(root).fontSize) || 16;
		const popRect = content.getBoundingClientRect();
		const triggerRect = trigger.getBoundingClientRect();
		const widthPx = popRect.width > 0 ? popRect.width : content.offsetWidth;
		const nextAlign: "start" | "end" = edge === "right" ? "start" : "end";
		const nextOffset =
			edge === "right"
				? popRect.left - triggerRect.left
				: triggerRect.right - popRect.right;
		const maxAvailablePx =
			popRect.width > 0
				? Math.floor(
						edge === "right"
							? root.clientWidth - COLLISION_PADDING_PX - popRect.left
							: popRect.right - COLLISION_PADDING_PX,
					)
				: root.clientWidth - 2 * COLLISION_PADDING_PX;
		const minWidthPx = MIN_WIDTH_REM * rem;
		const maxWidthPx = Math.max(minWidthPx, maxAvailablePx);
		setAlign(nextAlign);
		setAlignOffset(nextOffset);
		return { rem, widthPx, maxWidthPx };
	};
	const applyWidthPx = (
		nextWidthPx: number,
		maxWidthPx: number,
		rem: number,
	) => {
		const minWidthPx = MIN_WIDTH_REM * rem;
		const clampedPx = Math.min(maxWidthPx, Math.max(minWidthPx, nextWidthPx));
		setWidth(clampedPx / rem);
	};
	const onEdgePointerDown = (
		edge: ResizeEdge,
		e: ReactPointerEvent<HTMLDivElement>,
	) => {
		if (e.button !== 0) return;
		const anchor = anchorOppositeEdge(edge);
		if (!anchor) return;
		e.preventDefault();
		e.stopPropagation();
		e.currentTarget.setPointerCapture?.(e.pointerId);
		setDraggingEdge(edge);
		dragRef.current = {
			edge,
			pointerId: e.pointerId,
			x: e.clientX,
			widthPx: anchor.widthPx,
			maxWidthPx: anchor.maxWidthPx,
		};
	};
	const onEdgePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (drag?.pointerId !== e.pointerId || !contentRef.current) return;
		const root = contentRef.current.ownerDocument.documentElement;
		const rem = Number.parseFloat(getComputedStyle(root).fontSize) || 16;
		const direction = drag.edge === "left" ? -1 : 1;
		applyWidthPx(
			drag.widthPx + (e.clientX - drag.x) * direction,
			drag.maxWidthPx,
			rem,
		);
	};
	const onEdgePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = dragRef.current;
		if (drag?.pointerId !== e.pointerId) return;
		if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
			e.currentTarget.releasePointerCapture?.(e.pointerId);
		}
		stopDragging();
	};
	const onPrimaryKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
		if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
		const anchor = anchorOppositeEdge(primaryEdge);
		if (!anchor) return;
		e.preventDefault();
		e.stopPropagation();
		const delta = e.key === "ArrowLeft" ? -anchor.rem : anchor.rem;
		const direction = primaryEdge === "left" ? -1 : 1;
		applyWidthPx(
			anchor.widthPx + delta * direction,
			anchor.maxWidthPx,
			anchor.rem,
		);
	};

	const typed = newFolder.trim();
	const normalizedNew = typed ? normalizeNewFolderInput(typed) : "";
	const newValid = Boolean(
		normalizedNew && isValidPapersParentDir(normalizedNew),
	);

	const handleOpenChange = (next: boolean) => {
		setOpen(next);
		const trigger = triggerRef.current;
		if (next && trigger) {
			const { left, right } = trigger.getBoundingClientRect();
			const openFromRight =
				left + right > trigger.ownerDocument.documentElement.clientWidth;
			setPrimaryEdge(openFromRight ? "left" : "right");
			setAlign(openFromRight ? "end" : "start");
			setAlignOffset(0);
		} else if (!next) {
			setNewFolder("");
			stopDragging();
		}
		onOpenChange?.(next);
	};

	const select = (folder: string) => {
		handleOpenChange(false);
		onImport(folder);
	};

	return (
		<Popover open={open} onOpenChange={handleOpenChange}>
			<PopoverTrigger ref={triggerRef} asChild>
				{children}
			</PopoverTrigger>
			<PopoverContent
				ref={contentRef}
				aria-labelledby={titleId}
				align={align}
				alignOffset={alignOffset}
				side="bottom"
				sideOffset={4}
				collisionPadding={COLLISION_PADDING_PX}
				sticky="always"
				style={{
					width: `${width}rem`,
					maxWidth: `calc(100vw - ${2 * COLLISION_PADDING_PX}px)`,
				}}
				className="min-w-0 p-2 transition-none"
			>
				<div className="space-y-2">
					<p id={titleId} className="font-medium text-xs text-foreground">
						{t("references.importToFolder")}
					</p>
					<div className="agentero-scroll h-40 min-w-0 rounded-md border [scrollbar-gutter:stable]">
						<div className="space-y-0.5 p-1">
							{folders.map((folder) => {
								const active = folder === lastImportParentDir;
								const segments = folder.split("/");
								const leaf = segments.pop();
								const parent = segments.pop();
								const ancestors = segments.join("/");
								return (
									<button
										key={folder}
										type="button"
										disabled={importing}
										title={folder}
										aria-label={folder}
										aria-current={active || undefined}
										className={cn(
											"grid w-full grid-cols-[minmax(0,1fr)_0.75rem] items-center gap-2 rounded px-2 py-1.5 text-left text-xs outline-none transition-colors hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
											active && "bg-muted",
										)}
										onClick={() => select(folder)}
									>
										<span className="min-w-0 font-mono">
											{parent ? (
												<span className="flex text-caption text-muted-foreground">
													{ancestors ? (
														<span className="min-w-0 truncate">
															{ancestors}/
														</span>
													) : null}
													<span className="max-w-full shrink-0 [overflow-wrap:anywhere]">
														{parent}/
													</span>
												</span>
											) : null}
											<span className="block [overflow-wrap:anywhere]">
												{leaf}
											</span>
										</span>
										{active ? (
											<Check className="size-3 text-primary" aria-hidden />
										) : null}
									</button>
								);
							})}
						</div>
					</div>
					<div className="space-y-1">
						<Label
							htmlFor={`ref-new-folder-${citationId}`}
							className="text-caption text-muted-foreground"
						>
							{t("references.newFolder")}
						</Label>
						<div className="relative">
							<FolderPlus className="-translate-y-1/2 absolute top-1/2 left-2 size-3 text-muted-foreground" />
							<Input
								id={`ref-new-folder-${citationId}`}
								value={newFolder}
								onChange={(e) => setNewFolder(e.target.value)}
								placeholder={t("references.newFolderHint")}
								disabled={importing}
								spellCheck={false}
								className="h-7 pl-6 text-xs font-mono"
								onKeyDown={(e) => {
									if (e.key === "Enter" && newValid) {
										e.preventDefault();
										select(normalizedNew);
									}
								}}
							/>
						</div>
						{typed && !newValid ? (
							<p className="text-caption text-destructive">
								{t("references.invalidFolderPath")}
							</p>
						) : null}
					</div>
					{importing ? (
						<p className="flex items-center gap-1.5 text-caption text-muted-foreground">
							<LoaderCircle className="size-3 animate-spin" aria-hidden />
							{t("references.importing")}
						</p>
					) : null}
				</div>
				{(["left", "right"] as const).map((edge) => {
					const isPrimary = edge === primaryEdge;
					const sharedProps = {
						"data-resize-edge": edge,
						"data-dragging": draggingEdge === edge || undefined,
						className: cn(
							// Full margin hit zone (0.5rem inside padding + 0.25rem outside edge = 0.75rem);
							// 1px visual line via ::after sits on the popover border and only shows on hover/drag/focus.
							"absolute inset-y-2 z-10 w-3 cursor-col-resize touch-none bg-transparent outline-none",
							"after:pointer-events-none after:absolute after:inset-y-0 after:w-px after:bg-transparent after:transition-colors after:content-['']",
							"hover:after:bg-foreground/25 data-[dragging=true]:after:bg-foreground/35",
							isPrimary &&
								"focus-visible:after:bg-foreground/35 focus-visible:after:ring-1 focus-visible:after:ring-ring",
							edge === "left"
								? "-left-1 after:left-1"
								: "-right-1 after:right-1",
						),
						onDragStart: (e: ReactDragEvent<HTMLDivElement>) => {
							e.preventDefault();
							e.stopPropagation();
						},
						onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) =>
							onEdgePointerDown(edge, e),
						onPointerMove: onEdgePointerMove,
						onPointerUp: onEdgePointerUp,
						onPointerCancel: stopDragging,
						onLostPointerCapture: stopDragging,
					};
					if (isPrimary) {
						return (
							// biome-ignore lint/a11y/useSemanticElements: a focusable drag separator cannot be a native <hr>
							<div
								key={edge}
								role="separator"
								aria-orientation="vertical"
								aria-label={resizeLabel}
								aria-valuemin={MIN_WIDTH_REM}
								aria-valuenow={Math.round(width)}
								title={resizeLabel}
								tabIndex={0}
								onKeyDown={onPrimaryKeyDown}
								{...sharedProps}
							/>
						);
					}
					return <div key={edge} aria-hidden="true" {...sharedProps} />;
				})}
			</PopoverContent>
		</Popover>
	);
}
