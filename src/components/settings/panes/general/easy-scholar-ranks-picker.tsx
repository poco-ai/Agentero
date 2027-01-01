/**
 * Inline chip selector and drag-to-reorder control for EasyScholar rank
 * systems shown in the Library table and Paper Info.
 *
 * Enabled tags appear first in their exact left-to-right display order;
 * disabled tags sit after a subtle divider. Click any tag to toggle it
 * immediately, drag enabled tags (or press Alt+ArrowLeft/Right/Up/Down) to
 * reorder without re-fetching metadata.
 */
import { RotateCcw } from "lucide-react";
import {
	type KeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
import {
	DEFAULT_EASY_SCHOLAR_RANKS,
	EASY_SCHOLAR_RANK_IDS,
	type EasyScholarRankId,
	isDefaultEasyScholarRanks,
	reorderEasyScholarRanks,
	toggleEasyScholarRank,
} from "@/lib/settings/easy-scholar-ranks";

const DRAG_THRESHOLD_PX = 4;

type DropTarget = {
	/** Insertion slot in the enabled array (0..ranks.length). */
	slot: number;
	/** Enabled chip index that anchors the vertical drop indicator. */
	anchorIndex: number;
	side: "before" | "after";
};

type DragState = {
	id: EasyScholarRankId;
	fromIndex: number;
	drop: DropTarget | null;
};

function isNoOpSlot(fromIndex: number, slot: number): boolean {
	return slot === fromIndex || slot === fromIndex + 1;
}

export function EasyScholarRanksPicker({
	ranks,
	onChange,
	labelledBy,
}: {
	ranks: readonly EasyScholarRankId[];
	onChange: (next: EasyScholarRankId[]) => void;
	labelledBy?: string;
}) {
	const { t } = useTranslation("settings");
	const hintId = useId();
	const selected = useMemo(() => new Set(ranks), [ranks]);
	const disabledIds = useMemo(
		() => EASY_SCHOLAR_RANK_IDS.filter((id) => !selected.has(id)),
		[selected],
	);
	const isDefault = isDefaultEasyScholarRanks(ranks);
	const canReorder = ranks.length > 1;

	const [dragState, setDragState] = useState<DragState | null>(null);
	const itemRefs = useRef<Map<EasyScholarRankId, HTMLButtonElement>>(new Map());
	const focusAfterChange = useRef<EasyScholarRankId | null>(null);
	const didDragRef = useRef(false);
	const cleanupDragRef = useRef<(() => void) | null>(null);
	const ranksRef = useRef(ranks);
	ranksRef.current = ranks;
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	useEffect(() => () => cleanupDragRef.current?.(), []);
	useLayoutEffect(() => {
		const id = focusAfterChange.current;
		focusAfterChange.current = null;
		if (!id) return;
		itemRefs.current.get(id)?.focus({ preventScroll: true });
	});

	const toggleRank = (id: EasyScholarRankId) => {
		if (document.activeElement === itemRefs.current.get(id)) {
			focusAfterChange.current = id;
		}
		onChange(toggleEasyScholarRank(ranks, id));
	};

	const resolveDropTarget = (
		clientX: number,
		clientY: number,
	): DropTarget | null => {
		const list = ranksRef.current;
		const measured: { index: number; rect: DOMRect; rowDist: number }[] = [];
		let minRowDist = Number.POSITIVE_INFINITY;
		for (let i = 0; i < list.length; i++) {
			const rect = itemRefs.current.get(list[i])?.getBoundingClientRect();
			if (!rect) continue;
			const rowDist =
				clientY < rect.top
					? rect.top - clientY
					: clientY > rect.bottom
						? clientY - rect.bottom
						: 0;
			if (rowDist < minRowDist) minRowDist = rowDist;
			measured.push({ index: i, rect, rowDist });
		}
		if (!measured.length) return null;
		const row = measured.filter((item) => item.rowDist <= minRowDist + 1);
		for (const item of row) {
			if (clientX < item.rect.left + item.rect.width / 2) {
				return { slot: item.index, anchorIndex: item.index, side: "before" };
			}
		}
		const last = row[row.length - 1];
		return { slot: last.index + 1, anchorIndex: last.index, side: "after" };
	};

	const startPointerDrag = (
		e: ReactPointerEvent<HTMLButtonElement>,
		id: EasyScholarRankId,
		fromIndex: number,
	) => {
		if (e.button !== 0 || ranks.length <= 1) return;
		const dragEl = e.currentTarget;
		const pointerId = e.pointerId;
		const startX = e.clientX;
		const startY = e.clientY;
		let started = false;
		let currentDrop: DropTarget | null = null;

		const cleanup = () => {
			window.removeEventListener("pointermove", onMove, true);
			window.removeEventListener("pointerup", onUp, true);
			window.removeEventListener("pointercancel", onCancel, true);
			window.removeEventListener("keydown", onKeyDown, true);
			try {
				if (dragEl.hasPointerCapture(pointerId)) {
					dragEl.releasePointerCapture(pointerId);
				}
			} catch {
				// Ignore synthetic events without active pointer capture.
			}
			document.body.style.userSelect = "";
			cleanupDragRef.current = null;
		};

		const finish = (commit: boolean) => {
			cleanup();
			setDragState(null);
			if (!started) return;
			if (commit && currentDrop && !isNoOpSlot(fromIndex, currentDrop.slot)) {
				const list = ranksRef.current;
				const toIndex =
					currentDrop.slot > fromIndex + 1
						? currentDrop.slot - 1
						: currentDrop.slot;
				const targetId = list[toIndex];
				if (targetId && targetId !== id) {
					onChangeRef.current(reorderEasyScholarRanks(list, id, targetId));
				}
			}
			window.requestAnimationFrame(() => {
				didDragRef.current = false;
			});
		};

		const onMove = (moveEvent: PointerEvent) => {
			if (!started) {
				const dist = Math.hypot(
					moveEvent.clientX - startX,
					moveEvent.clientY - startY,
				);
				if (dist < DRAG_THRESHOLD_PX) return;
				started = true;
				didDragRef.current = true;
				document.body.style.userSelect = "none";
				try {
					dragEl.setPointerCapture(pointerId);
				} catch {
					// Fallback to window capture listeners when pointer capture is unsupported.
				}
			}
			moveEvent.stopPropagation();
			const drop = resolveDropTarget(moveEvent.clientX, moveEvent.clientY);
			currentDrop = drop;
			setDragState({ id, fromIndex, drop });
		};

		const onUp = (upEvent: PointerEvent) => {
			if (started) upEvent.stopPropagation();
			finish(true);
		};
		const onCancel = () => finish(false);
		const onKeyDown = (keyEvent: globalThis.KeyboardEvent) => {
			if (keyEvent.key === "Escape") {
				keyEvent.preventDefault();
				keyEvent.stopPropagation();
				finish(false);
			}
		};

		cleanupDragRef.current?.();
		cleanupDragRef.current = cleanup;
		window.addEventListener("pointermove", onMove, true);
		window.addEventListener("pointerup", onUp, true);
		window.addEventListener("pointercancel", onCancel, true);
		window.addEventListener("keydown", onKeyDown, true);
	};

	const handleReorderKeyDown = (
		e: KeyboardEvent<HTMLButtonElement>,
		id: EasyScholarRankId,
		index: number,
	) => {
		if (!e.altKey) return;
		const delta =
			e.key === "ArrowLeft" || e.key === "ArrowUp"
				? -1
				: e.key === "ArrowRight" || e.key === "ArrowDown"
					? 1
					: 0;
		if (delta === 0) return;
		e.preventDefault();
		const targetId = ranks[index + delta];
		if (targetId) {
			focusAfterChange.current = id;
			onChange(reorderEasyScholarRanks(ranks, id, targetId));
		}
	};

	const hintText =
		ranks.length === 0
			? t("general.easyScholar.ranksPlaceholder")
			: canReorder
				? t("general.easyScholar.ranksReorderHint")
				: null;

	const showFooter = Boolean(hintText) || !isDefault;

	return (
		<div className="min-w-0 flex-1">
			<fieldset
				id="easy-scholar-ranks"
				aria-labelledby={labelledBy}
				aria-label={
					labelledBy ? undefined : t("general.easyScholar.ranksLabel")
				}
				aria-describedby={hintText ? hintId : undefined}
				className="m-0 min-w-0 border-0 p-0"
			>
				<div className="flex flex-wrap items-center gap-1.5 select-none">
					{ranks.map((id, index) => {
						const isDragging = dragState?.id === id;
						const dropSide =
							dragState?.drop &&
							!isNoOpSlot(dragState.fromIndex, dragState.drop.slot) &&
							dragState.drop.anchorIndex === index
								? dragState.drop.side
								: null;
						return (
							<button
								key={id}
								type="button"
								ref={(el) => {
									if (el) itemRefs.current.set(id, el);
									else itemRefs.current.delete(id);
								}}
								aria-pressed={true}
								aria-keyshortcuts={
									canReorder
										? "Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown"
										: undefined
								}
								className={cn(
									"relative inline-flex h-6 shrink-0 items-center rounded-md border border-(--hairline-strong) bg-secondary px-2 font-medium text-secondary-foreground text-xs leading-none outline-none",
									"transition-[color,background-color,border-color,opacity,transform] duration-(--motion-duration-micro) ease-(--motion-ease-out) motion-reduce:transition-none",
									"hover:border-foreground/25 hover:bg-accent",
									"focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/45",
									"active:scale-[0.97]",
									canReorder
										? "cursor-grab active:cursor-grabbing"
										: "cursor-pointer",
									isDragging && "opacity-45",
								)}
								onPointerDown={(e) => startPointerDrag(e, id, index)}
								onClick={(e) => {
									if (didDragRef.current) {
										e.preventDefault();
										return;
									}
									toggleRank(id);
								}}
								onKeyDown={(e) => handleReorderKeyDown(e, id, index)}
							>
								{dropSide === "before" ? (
									<span
										aria-hidden
										className="pointer-events-none absolute -left-[4px] inset-y-0.5 w-0.5 rounded-full bg-primary"
									/>
								) : null}
								{t(`general.easyScholar.rankNames.${id}`)}
								{dropSide === "after" ? (
									<span
										aria-hidden
										className="pointer-events-none absolute -right-[4px] inset-y-0.5 w-0.5 rounded-full bg-primary"
									/>
								) : null}
							</button>
						);
					})}
					{disabledIds.map((id) => (
						<button
							key={id}
							type="button"
							ref={(el) => {
								if (el) itemRefs.current.set(id, el);
								else itemRefs.current.delete(id);
							}}
							aria-pressed={false}
							className={cn(
								"inline-flex h-6 shrink-0 cursor-pointer items-center rounded-md border border-dashed border-(--hairline-strong) bg-transparent px-2 text-muted-foreground/75 text-xs leading-none outline-none",
								"transition-[color,background-color,border-color,transform] duration-(--motion-duration-micro) ease-(--motion-ease-out) motion-reduce:transition-none",
								"hover:border-foreground/30 hover:bg-muted/40 hover:text-foreground",
								"focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/45",
								"active:scale-[0.97]",
							)}
							onClick={() => toggleRank(id)}
						>
							{t(`general.easyScholar.rankNames.${id}`)}
						</button>
					))}
				</div>
			</fieldset>
			{showFooter ? (
				<div className="mt-1.5 flex items-center justify-between gap-2">
					{hintText ? (
						<p id={hintId} className="text-caption text-muted-foreground/75">
							{hintText}
						</p>
					) : (
						<span />
					)}
					{isDefault ? null : (
						<button
							type="button"
							className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-caption text-muted-foreground outline-none transition-[color,background-color] duration-(--motion-duration-micro) ease-(--motion-ease-out) hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
							onClick={(e) => {
								if (e.currentTarget === document.activeElement) {
									focusAfterChange.current = DEFAULT_EASY_SCHOLAR_RANKS[0];
								}
								onChange([...DEFAULT_EASY_SCHOLAR_RANKS]);
							}}
						>
							<RotateCcw className="size-3" aria-hidden />
							{t("general.easyScholar.ranksReset")}
						</button>
					)}
				</div>
			) : null}
		</div>
	);
}
