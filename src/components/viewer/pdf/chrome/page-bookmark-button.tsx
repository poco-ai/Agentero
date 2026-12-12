import { Bookmark } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
export function PageBookmarkButton({
	pageIndex,
	pageBookmarked,
	pageHovered,
	bookmarkSaving,
	onBookmarkPage,
	pdfDark,
}: {
	pageIndex: number;
	pageBookmarked: boolean;
	pageHovered?: boolean;
	bookmarkSaving?: boolean;
	onBookmarkPage: (pageIndex: number) => void;
	pdfDark: boolean;
}) {
	const { t } = useTranslation("viewer");
	return (
		<button
			type="button"
			data-pdf-chrome
			className={cn(
				"absolute top-2 right-2 z-10 flex size-7 items-center justify-center rounded-sm transition-[color,opacity,transform] duration-150 hover:opacity-100 active:scale-90 focus-visible:opacity-100 focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-current motion-reduce:transform-none motion-reduce:transition-none",
				pageBookmarked
					? pdfDark
						? "text-[#ef8791]"
						: "text-[#bd4554]"
					: pdfDark
						? "text-white/50 hover:text-[#ef8791]"
						: "text-black/35 hover:text-[#bd4554]",
				pageBookmarked
					? "opacity-100"
					: pageHovered
						? "opacity-70"
						: "opacity-0 group-hover/pdf-page:opacity-70 [@media(hover:none)]:opacity-60",
			)}
			disabled={bookmarkSaving}
			aria-busy={bookmarkSaving}
			aria-pressed={pageBookmarked}
			aria-label={t(
				pageBookmarked ? "pdf.bookmarks.removePage" : "pdf.bookmarks.addPage",
				{ page: pageIndex + 1 },
			)}
			title={t(
				pageBookmarked ? "pdf.bookmarks.removePage" : "pdf.bookmarks.addPage",
				{ page: pageIndex + 1 },
			)}
			onPointerDown={(event) => event.stopPropagation()}
			onClick={(event) => {
				event.stopPropagation();
				onBookmarkPage(pageIndex);
			}}
		>
			<Bookmark
				className="size-4"
				strokeWidth={1.75}
				fill={pageBookmarked ? "currentColor" : "none"}
			/>
		</button>
	);
}
