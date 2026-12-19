/**
 * Shared paper tag suggestion hook and picker UI.
 *
 * Used by both the library row/card right-click "Tags" submenu and the
 * sidebar Paper Info "Add tag…" combobox so both entry points share the exact
 * same library-wide candidate list, color resolution, matching, and creation
 * rules.
 */
import { Check, Plus, Search, X } from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { cn } from "@/lib/core/utils";
import { libraryStore, setLibraryPaperTags } from "@/lib/paper/library-store";
import {
	collectLibraryTags,
	filterTagSuggestions,
	paperHasTag,
	resolveTagForPaper,
	type TagSuggestionResult,
	togglePaperTag,
} from "@/lib/paper/tag-catalog";
import type { PaperTag, PaperTagInput } from "@/lib/paper/tags";
import type { PaperMetadata } from "@/lib/paper/types";
import { errorMessage, notifyError } from "@/lib/platform/notify";
import { type TagColorId, tagSwatchStyle } from "@/lib/ui/tag-colors";

function normalizeRelPath(path: string | null | undefined): string {
	return (path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

/**
 * Subscribe to the full library's editable tags and filter them for `query`.
 */
export function useLibraryTagSuggestions(
	query: string,
	options?: { exclude?: readonly PaperTagInput[] },
): TagSuggestionResult & { catalogTags: PaperTag[] } {
	const papers = useStore(libraryStore, (s) => s.papers);
	const catalogTags = useMemo(() => collectLibraryTags(papers), [papers]);
	const exclude = options?.exclude;
	const filtered = useMemo(
		() => filterTagSuggestions(catalogTags, query, { exclude }),
		[catalogTags, query, exclude],
	);
	return { catalogTags, ...filtered };
}

/** Small leading swatch dot for a tag row (colored swatch or neutral ring). */
export function TagColorDot({ color }: { color?: TagColorId | null }) {
	const swatch = tagSwatchStyle(color);
	return (
		<span
			className={cn(
				"size-2 shrink-0 rounded-full",
				swatch ? "ring-1 ring-black/10" : "bg-muted-foreground/35",
			)}
			style={swatch}
			aria-hidden
		/>
	);
}

/**
 * Shared option list used by both the right-click tag picker panel and the
 * sidebar tag autocomplete dropdown.
 */
export function TagSuggestionList({
	id,
	matches,
	activeIndex,
	createLabel,
	emptyLabel,
	isChecked,
	busy = false,
	onHoverIndex,
	onSelectTag,
	onCreate,
	className,
}: {
	id: string;
	matches: readonly PaperTag[];
	activeIndex: number;
	createLabel?: string | null;
	emptyLabel?: string | null;
	isChecked?: (tag: PaperTag) => boolean;
	busy?: boolean;
	onHoverIndex: (index: number) => void;
	onSelectTag: (tag: PaperTag) => void;
	onCreate?: () => void;
	className?: string;
}) {
	const listRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (activeIndex < 0) return;
		const active = listRef.current?.querySelector<HTMLElement>(
			`[data-option-index="${activeIndex}"]`,
		);
		active?.scrollIntoView({ block: "nearest" });
	}, [activeIndex]);

	const hasCreate = Boolean(createLabel && onCreate);
	const createIndex = matches.length;

	return (
		<div
			ref={listRef}
			id={id}
			role="listbox"
			aria-busy={busy || undefined}
			className={cn(
				"flex max-h-56 flex-col gap-0.5 overflow-y-auto transition-opacity",
				busy && "opacity-60",
				className,
			)}
		>
			{matches.length === 0 && !hasCreate ? (
				emptyLabel ? (
					<div className="px-2 py-3 text-center text-muted-foreground text-xs">
						{emptyLabel}
					</div>
				) : null
			) : null}
			{matches.map((tag, index) => {
				const checked = isChecked ? isChecked(tag) : false;
				const active = index === activeIndex;
				return (
					<button
						key={tag.name}
						id={`${id}-opt-${index}`}
						type="button"
						role="option"
						aria-selected={isChecked ? checked : active}
						data-option-index={index}
						data-tag-option={tag.name}
						data-checked={checked ? "true" : undefined}
						data-active={active ? "true" : undefined}
						onMouseDown={(event) => {
							// Keep focus on the search / combobox input across clicks.
							event.preventDefault();
						}}
						onMouseEnter={() => onHoverIndex(index)}
						onClick={(event) => {
							event.stopPropagation();
							onSelectTag(tag);
						}}
						className={cn(
							"flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none",
							active
								? "bg-accent text-accent-foreground"
								: "hover:bg-accent/70",
						)}
					>
						<TagColorDot color={tag.color} />
						<span className="min-w-0 flex-1 truncate">{tag.name}</span>
						{isChecked ? (
							<Check
								className={cn(
									"size-3.5 shrink-0 text-primary transition-opacity",
									checked ? "opacity-100" : "opacity-0",
								)}
								aria-hidden
							/>
						) : null}
					</button>
				);
			})}
			{hasCreate ? (
				<button
					id={`${id}-opt-${createIndex}`}
					type="button"
					role="option"
					aria-selected={activeIndex === createIndex}
					data-option-index={createIndex}
					data-tag-create="true"
					data-active={activeIndex === createIndex ? "true" : undefined}
					onMouseDown={(event) => event.preventDefault()}
					onMouseEnter={() => onHoverIndex(createIndex)}
					onClick={(event) => {
						event.stopPropagation();
						onCreate?.();
					}}
					className={cn(
						"flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors outline-none",
						activeIndex === createIndex
							? "bg-accent text-accent-foreground"
							: "text-foreground hover:bg-accent/70",
					)}
				>
					<Plus
						className="size-3.5 shrink-0 text-muted-foreground"
						aria-hidden
					/>
					<span className="min-w-0 flex-1 truncate">{createLabel}</span>
				</button>
			) : null}
		</div>
	);
}

/**
 * Interactive tag picker panel rendered inside the single-paper context /
 * dropdown "Tags" submenu. Stays open across toggles; Escape or clicking
 * outside closes the menu.
 */
export function PaperTagPickerPanel({
	paper,
	vaultPath,
}: {
	paper: PaperMetadata;
	vaultPath: string;
}) {
	const { t } = useTranslation("sidebar");
	const listId = useId();
	const inputRef = useRef<HTMLInputElement>(null);
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);

	const relPath = normalizeRelPath(paper.path);
	const livePaper = useStore(libraryStore, (s) =>
		relPath ? s.paperMetaByRelPath.get(relPath) : undefined,
	);
	const currentTags = livePaper?.tags ?? paper.tags ?? [];

	const { catalogTags, matches, canCreate, trimmedQuery } =
		useLibraryTagSuggestions(query);
	const totalItems = matches.length + (canCreate ? 1 : 0);

	// Focus search input when the submenu opens so typing starts immediately.
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			inputRef.current?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	}, []);

	// Keep highlight valid as query / tag list updates.
	const clampedActiveIndex =
		totalItems === 0 ? -1 : Math.min(Math.max(activeIndex, 0), totalItems - 1);

	const applyToggle = async (tag: PaperTag): Promise<boolean> => {
		if (!vaultPath || !paper.path || busyRef.current) return false;
		const latest =
			(relPath
				? libraryStore.getState().paperMetaByRelPath.get(relPath)?.tags
				: undefined) ?? currentTags;
		const { nextTags } = togglePaperTag(latest, tag);
		busyRef.current = true;
		setBusy(true);
		try {
			await setLibraryPaperTags(vaultPath, paper.path, nextTags);
			return true;
		} catch (error) {
			notifyError(t("paperInfo.tagsSaveFailed"), {
				description: errorMessage(error),
			});
			return false;
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	};

	const handleCreate = () => {
		if (busyRef.current) return;
		const resolved = resolveTagForPaper(catalogTags, query);
		if (!resolved) return;
		void applyToggle(resolved).then((ok) => {
			if (ok) {
				setQuery("");
				setActiveIndex(0);
			}
		});
	};

	const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
		// Let Escape bubble to Radix Menu so the submenu/menu closes normally.
		if (event.key === "Escape") return;
		// Stop every other key from reaching Radix Menu typeahead / roving focus.
		event.stopPropagation();

		if (event.nativeEvent.isComposing || event.keyCode === 229) return;

		if (event.key === "ArrowDown") {
			event.preventDefault();
			if (totalItems > 0) {
				setActiveIndex((prev) =>
					prev < 0 || prev >= totalItems - 1 ? 0 : prev + 1,
				);
			}
			return;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			if (totalItems > 0) {
				setActiveIndex((prev) =>
					prev <= 0 || prev >= totalItems ? totalItems - 1 : prev - 1,
				);
			}
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			if (busyRef.current) return;
			if (clampedActiveIndex >= 0 && clampedActiveIndex < matches.length) {
				const selected = matches[clampedActiveIndex];
				if (selected) void applyToggle(selected);
			} else if (canCreate && clampedActiveIndex === matches.length) {
				handleCreate();
			} else {
				const resolved = resolveTagForPaper(catalogTags, query);
				if (resolved) {
					const shouldClear = canCreate;
					void applyToggle(resolved).then((ok) => {
						if (ok && shouldClear) {
							setQuery("");
							setActiveIndex(0);
						}
					});
				}
			}
		}
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: isolates submenu keyboard & pointer events from Radix menu typeahead and table row click
		<div
			data-paper-tag-picker
			className="flex w-56 flex-col gap-1 p-1"
			onKeyDown={handleKeyDown}
			onClick={(event) => event.stopPropagation()}
			onDoubleClick={(event) => event.stopPropagation()}
			onPointerDown={(event) => event.stopPropagation()}
		>
			<div className="flex items-center gap-1.5 border-b px-1.5 pb-1.5">
				<Search
					className="size-3.5 shrink-0 text-muted-foreground"
					aria-hidden
				/>
				<input
					ref={inputRef}
					type="text"
					value={query}
					role="combobox"
					aria-expanded="true"
					aria-autocomplete="list"
					aria-controls={listId}
					aria-activedescendant={
						clampedActiveIndex >= 0
							? `${listId}-opt-${clampedActiveIndex}`
							: undefined
					}
					aria-label={t("papersLibrary.tagPicker.searchPlaceholder")}
					placeholder={t("papersLibrary.tagPicker.searchPlaceholder")}
					onChange={(event) => {
						setQuery(event.target.value);
						setActiveIndex(0);
					}}
					className="w-full min-w-0 bg-transparent text-xs placeholder:text-muted-foreground/60 focus:outline-none"
				/>
				{query ? (
					<button
						type="button"
						aria-label={t("papersLibrary.tagPicker.clearSearch")}
						onMouseDown={(event) => event.preventDefault()}
						onClick={(event) => {
							event.stopPropagation();
							setQuery("");
							setActiveIndex(0);
							inputRef.current?.focus();
						}}
						className="rounded p-0.5 text-muted-foreground hover:text-foreground"
					>
						<X className="size-3" aria-hidden />
					</button>
				) : null}
			</div>
			<TagSuggestionList
				id={listId}
				matches={matches}
				activeIndex={clampedActiveIndex}
				createLabel={
					canCreate
						? t("papersLibrary.tagPicker.create", { name: trimmedQuery })
						: null
				}
				emptyLabel={trimmedQuery ? null : t("papersLibrary.tagPicker.empty")}
				isChecked={(tag) => paperHasTag(currentTags, tag.name)}
				busy={busy}
				onHoverIndex={setActiveIndex}
				onSelectTag={(tag) => {
					void applyToggle(tag);
				}}
				onCreate={handleCreate}
			/>
		</div>
	);
}
