import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useHighlightPalette } from "@/hooks/use-highlight-palette";
import {
	type HighlightColor,
	normalizeHighlightColor,
} from "@/lib/pdf/highlight/palette";
import type { PdfHighlight } from "@/lib/pdf/highlight/types";
import type { SelectionCommentDraft } from "../types";

export type ReaderActions = {
	marks: PdfHighlight[];
	draft: SelectionCommentDraft | null;
	saveDraft: (value: string) => void;
	closeDraft: () => void;
	update: (page: number, id: string, value: string) => void;
	recolor: (page: number, id: string, color: HighlightColor) => void;
	remove: (page: number, id: string) => void;
	editable: (id: string) => boolean;
};
export function ReaderEditor({
	actions,
	mark,
	onClose,
}: {
	actions: ReaderActions;
	mark?: PdfHighlight;
	onClose: () => void;
}) {
	const { t } = useTranslation("viewer");
	const palette = useHighlightPalette();
	const [value, setValue] = useState(mark?.comment ?? "");
	const readOnly = mark && !actions.editable(mark.id);
	function save() {
		if (readOnly) return;
		if (mark) actions.update(mark.page - 1, mark.id, value);
		else if (value.trim()) actions.saveDraft(value);
		else return;
		onClose();
	}
	return (
		<form
			data-selection-ui=""
			aria-label={t("selection.highlightMenuLabel")}
			className="absolute right-4 bottom-14 z-50 flex w-80 max-w-[calc(100%-2rem)] origin-bottom-right flex-col gap-2 rounded-xl border bg-popover p-3 text-popover-foreground shadow-xl motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:slide-in-from-bottom-2 duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:animate-none"
			onSubmit={(e) => {
				e.preventDefault();
				save();
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.stopPropagation();
					onClose();
				}
				if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
			}}
		>
			<div className="line-clamp-2 text-xs text-muted-foreground">
				{mark?.readerAnchors?.[0]?.quote ?? mark?.quote ?? actions.draft?.quote}
			</div>
			{readOnly ? (
				<p className="text-sm">
					{mark.comment || t("selection.nativeAnnotation")}
				</p>
			) : (
				<>
					{mark && (
						<div className="flex gap-2">
							{palette.colors.map((swatch) => (
								<button
									key={swatch.hex}
									className="size-5 rounded-full ring-offset-2 aria-pressed:ring-1"
									type="button"
									aria-pressed={
										normalizeHighlightColor(mark.color) === swatch.hex
									}
									aria-label={t(`selection.color.${swatch.name}`)}
									style={{ background: swatch.hex }}
									onClick={() =>
										actions.recolor(mark.page - 1, mark.id, swatch.hex)
									}
								/>
							))}
						</div>
					)}
					<textarea
						className="min-h-20 resize-y rounded-md border bg-background p-2 text-sm"
						aria-label={t("selection.editComment")}
						placeholder={t("selection.note")}
						value={value}
						onChange={(e) => setValue(e.currentTarget.value)}
					/>
				</>
			)}
			<div className="flex justify-end gap-1">
				{mark && !readOnly && (
					<Button
						type="button"
						variant="ghost"
						size="xs"
						className="mr-auto text-destructive"
						onClick={() => {
							actions.remove(mark.page - 1, mark.id);
							onClose();
						}}
					>
						{t("selection.removeHighlight")}
					</Button>
				)}
				<Button type="button" size="xs" variant="ghost" onClick={onClose}>
					{t("pdf.reader.close")}
				</Button>
				{!readOnly && (
					<Button type="submit" size="xs" disabled={!mark && !value.trim()}>
						{t("pdf.reader.save")}
					</Button>
				)}
			</div>
		</form>
	);
}
