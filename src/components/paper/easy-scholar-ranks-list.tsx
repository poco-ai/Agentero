/**
 * Shared checklist + drag-to-reorder control for EasyScholar rank systems.
 *
 * Enabled systems sit at the top in their exact display order (left-to-right in
 * the Library publication cell and Paper Info) and can be dragged (or reordered
 * with Alt+ArrowUp / Alt+ArrowDown) to change display order without re-fetching
 * paper metadata. Disabled systems sit below in canonical order.
 */
import { Check, GripVertical, RotateCcw } from "lucide-react";
import {
	type KeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useEffect,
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
} from "@/lib/paper/easy-scholar-ranks";

const DRAG_THRESHOLD_PX = 4;

type DragState = {
	id: EasyScholarRankId;
	fromIndex: number;
	overIndex: number;
};

export function EasyScholarRanksList({
	ranks,
	onChange,
	maxListHeightClass = "max-h-64",
}: {
	ranks: readonly EasyScholarRankId[];
	onChange: (next: EasyScholarRankId[]) => void;
	maxListHeightClass?: string;
}) {
	const { t } = useTranslation("settings");
	const selected = useMemo(() => new Set(ranks), [ranks]);
	const disabledIds = useMemo(
		() => EASY_SCHOLAR_RANK_IDS.filter((id) => !selected.has(id)),
		[selected],
	);
	const isDefault = isDefaultEasyScholarRanks(ranks);

	const [dragState, setDragState] = useState<DragState | null>(null);
	const itemRefs = useRef<Map<EasyScholarRankId, HTMLDivElement>>(new Map());
	const didDragRef = useRef(false);
	const cleanupDragRef = useRef<(() => void) | null>(null);
	const ranksRef = useRef(ranks);
	ranksRef.current = ranks;
	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;

	useEffect(() => () => cleanupDragRef.current?.(), []);

	const startPointerDrag = (
		e: ReactPointerEvent<HTMLDivElement>,
		id: EasyScholarRankId,
		fromIndex: number,
	) => {
		if (e.button !== 0 || ranks.length <= 1) return;
		const dragEl = e.currentTarget;
		const pointerId = e.pointerId;
		const startY = e.clientY;
		let started = false;
		let currentOver = fromIndex;

		const resolveOverIndex = (clientY: number): number => {
			const list = ranksRef.current;
			if (list.length <= 1) return 0;
			let firstTop = Number.POSITIVE_INFINITY;
			for (let i = 0; i < list.length; i++) {
				const rect = itemRefs.current.get(list[i])?.getBoundingClientRect();
				if (!rect) continue;
				if (i === 0) firstTop = rect.top;
				if (clientY <= rect.bottom) return i;
			}
			return clientY < firstTop ? 0 : list.length - 1;
		};

		const cleanup = () => {
			window.removeEventListener("pointermove", onMove, true);
			window.removeEventListener("pointerup", onUp, true);
			window.removeEventListener("pointercancel", onCancel, true);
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

		const onMove = (moveEvent: PointerEvent) => {
			if (!started) {
				if (Math.abs(moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) return;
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
			const nextOver = resolveOverIndex(moveEvent.clientY);
			currentOver = nextOver;
			setDragState({ id, fromIndex, overIndex: nextOver });
		};

		const finish = (commit: boolean) => {
			cleanup();
			setDragState(null);
			if (started) {
				if (commit && currentOver !== fromIndex) {
					const list = ranksRef.current;
					const targetId = list[currentOver];
					if (targetId && targetId !== id) {
						onChangeRef.current(reorderEasyScholarRanks(list, id, targetId));
					}
				}
				window.requestAnimationFrame(() => {
					didDragRef.current = false;
				});
			}
		};

		const onUp = (upEvent: PointerEvent) => {
			if (started) upEvent.stopPropagation();
			finish(true);
		};
		const onCancel = () => finish(false);

		cleanupDragRef.current?.();
		cleanupDragRef.current = cleanup;
		window.addEventListener("pointermove", onMove, true);
		window.addEventListener("pointerup", onUp, true);
		window.addEventListener("pointercancel", onCancel, true);
	};

	const handleKeyDown = (
		e: KeyboardEvent<HTMLDivElement>,
		id: EasyScholarRankId,
		index: number,
	) => {
		if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
			const nextIndex = e.key === "ArrowUp" ? index - 1 : index + 1;
			const targetId = ranks[nextIndex];
			if (!targetId) return;
			e.preventDefault();
			onChange(reorderEasyScholarRanks(ranks, id, targetId));
			return;
		}
		if (e.key === "Enter" || e.key === " ") {
			e.preventDefault();
			onChange(toggleEasyScholarRank(ranks, id));
		}
	};

	return (
		<div>
			{ranks.length > 1 ? (
				<p className="px-2 pb-1 text-[11px] text-muted-foreground/80">
					{t("general.easyScholar.ranksReorderHint")}
				</p>
			) : null}
			<div
				className={cn(
					"flex flex-col gap-0.5 overflow-y-auto select-none",
					maxListHeightClass,
				)}
			>
				{ranks.map((id, index) => {
					const isDragging = dragState?.id === id;
					const dropBefore =
						dragState !== null &&
						dragState.overIndex === index &&
						dragState.fromIndex > index;
					const dropAfter =
						dragState !== null &&
						dragState.overIndex === index &&
						dragState.fromIndex < index;
					return (
						// biome-ignore lint/a11y/useSemanticElements: draggable sortable row combining handle and toggle
						<div
							key={id}
							ref={(el) => {
								if (el) itemRefs.current.set(id, el);
								else itemRefs.current.delete(id);
							}}
							role="button"
							tabIndex={0}
							aria-pressed={true}
							className={cn(
								"relative flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-xs",
								"bg-muted/50 hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
								isDragging && "opacity-45",
							)}
							onPointerDown={(e) => startPointerDrag(e, id, index)}
							onClick={(e) => {
								if (didDragRef.current) return;
								if ((e.target as HTMLElement).closest("[data-drag-handle]")) {
									return;
								}
								onChange(toggleEasyScholarRank(ranks, id));
							}}
							onKeyDown={(e) => handleKeyDown(e, id, index)}
						>
							{dropBefore ? (
								<span
									className="pointer-events-none absolute inset-x-1 top-0 h-0.5 rounded-full bg-primary"
									aria-hidden
								/>
							) : null}
							{dropAfter ? (
								<span
									className="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-primary"
									aria-hidden
								/>
							) : null}
							<span
								data-drag-handle
								className={cn(
									"flex size-4 shrink-0 items-center justify-center text-muted-foreground/60",
									ranks.length > 1
										? "cursor-grab hover:text-foreground active:cursor-grabbing"
										: "opacity-30",
								)}
								aria-hidden
							>
								<GripVertical className="size-3.5" />
							</span>
							<span
								className="flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-primary bg-primary text-primary-foreground"
								aria-hidden
							>
								<Check className="size-3.5" />
							</span>
							<span className="min-w-0 flex-1 truncate">
								{t(`general.easyScholar.rankNames.${id}`)}
							</span>
						</div>
					);
				})}
				{ranks.length > 0 && disabledIds.length > 0 ? (
					<div className="my-1 h-px bg-border/70" />
				) : null}
				{disabledIds.map((id) => (
					<button
						key={id}
						type="button"
						aria-pressed={false}
						className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-xs hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
						onClick={() => onChange(toggleEasyScholarRank(ranks, id))}
					>
						<span className="size-4 shrink-0" aria-hidden />
						<span
							className="flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-muted-foreground/40"
							aria-hidden
						/>
						<span className="min-w-0 flex-1 truncate text-muted-foreground">
							{t(`general.easyScholar.rankNames.${id}`)}
						</span>
					</button>
				))}
			</div>
			{isDefault ? null : (
				<>
					<div className="my-1.5 h-px bg-border" />
					<button
						type="button"
						className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-muted-foreground text-xs hover:bg-muted/60 hover:text-foreground"
						onClick={() => onChange([...DEFAULT_EASY_SCHOLAR_RANKS])}
					>
						<RotateCcw className="size-3" aria-hidden />
						{t("general.easyScholar.ranksReset")}
					</button>
				</>
			)}
		</div>
	);
}
