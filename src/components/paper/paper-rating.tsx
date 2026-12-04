import { Star } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { normalizeRelPaperPath } from "@/lib/core/path";
import { isTauri } from "@/lib/core/tauri";
import { cn } from "@/lib/core/utils";
import { libraryStore, setLibraryPaperRating } from "@/lib/paper/library-store";
import type { PaperMetadata } from "@/lib/paper/types";

const STARS = [1, 2, 3, 4, 5] as const;

export function RatingStars({
	rating,
	label,
	disabled,
	revealUnrated = false,
	onChange,
}: {
	rating: number | null;
	label: string;
	disabled?: boolean;
	revealUnrated?: boolean;
	onChange: (rating: number | null) => void;
}) {
	const { t } = useTranslation("sidebar");
	const [preview, setPreview] = useState<number | null>(null);
	const display = preview ?? rating ?? 0;
	return (
		<div
			role="slider"
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={5}
			aria-valuenow={rating ?? 0}
			aria-valuetext={
				rating ? t("paperInfo.ratingValue", { rating }) : t("paperInfo.unrated")
			}
			aria-disabled={disabled || undefined}
			tabIndex={disabled ? -1 : 0}
			className={cn(
				"group/rating flex w-full min-w-0 max-w-28 items-center rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
				!disabled && "cursor-pointer",
			)}
			onClick={(event) => event.stopPropagation()}
			onDoubleClick={(event) => event.stopPropagation()}
			onPointerDown={(event) => {
				event.stopPropagation();
				if (!disabled && event.button === 0 && event.pointerType !== "touch") {
					event.currentTarget.focus({ preventScroll: true });
				}
			}}
			onPointerLeave={() => setPreview(null)}
			onKeyDown={(event) => {
				if (disabled || event.metaKey || event.ctrlKey || event.altKey) return;
				let next: number;
				switch (event.key) {
					case "ArrowLeft":
					case "ArrowDown":
						next = Math.max(0, (rating ?? 0) - 1);
						break;
					case "ArrowRight":
					case "ArrowUp":
						next = Math.min(5, (rating ?? 0) + 1);
						break;
					case "Home":
						next = 0;
						break;
					case "End":
						next = 5;
						break;
					default:
						if (!/^[0-5]$/.test(event.key)) return;
						next = Number(event.key);
				}
				event.preventDefault();
				event.stopPropagation();
				setPreview(null);
				onChange(next || null);
			}}
		>
			{STARS.map((star) => (
				<button
					key={star}
					type="button"
					tabIndex={-1}
					disabled={disabled}
					aria-hidden="true"
					className="flex min-w-0 flex-1 items-center justify-center py-2"
					onPointerEnter={() => {
						if (!disabled) setPreview(star);
					}}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => {
						if (disabled) return;
						setPreview(null);
						onChange(rating === star ? null : star);
					}}
				>
					<Star
						className={cn(
							"aspect-square w-[85%] max-w-4",
							star <= display
								? "fill-current text-amber-700 dark:text-amber-300"
								: "text-muted-foreground/60",
							!rating &&
								preview === null &&
								!revealUnrated &&
								"opacity-0 group-hover/rating:opacity-100 group-focus-within/rating:opacity-100",
						)}
					/>
				</button>
			))}
		</div>
	);
}

export function PaperRating({
	paper,
	vaultPath,
	label,
	revealUnrated,
}: {
	paper: PaperMetadata;
	vaultPath?: string | null;
	label: string;
	revealUnrated?: boolean;
}) {
	const path = normalizeRelPaperPath(paper.path);
	const rating = useStore(libraryStore, (state) => {
		const optimistic = state.optimisticRatings.get(path);
		if (optimistic !== undefined) return optimistic;
		return (state.paperMetaByRelPath.get(path) ?? paper).rating ?? null;
	});
	return (
		<RatingStars
			key={path}
			label={paper.title ? `${label}: ${paper.title}` : label}
			rating={rating}
			disabled={!vaultPath || !path || !isTauri()}
			revealUnrated={revealUnrated}
			onChange={(rating) => {
				if (vaultPath) void setLibraryPaperRating(vaultPath, paper, rating);
			}}
		/>
	);
}
