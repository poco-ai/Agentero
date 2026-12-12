import {
	ChevronDown,
	ChevronUp,
	Copy,
	Languages,
	MessageCircle,
	Minus,
	NotebookPen,
	Plus,
	Search,
	TextSelect,
	X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { PdfReadingControls } from "@/components/viewer/pdf/types";
import { copyTextToClipboard } from "@/lib/core/clipboard";
import { basenameOf } from "@/lib/core/path";
import { canonicalPaperPdfPath } from "@/lib/paper";
import type { PaperMetadata } from "@/lib/paper/types";
import { stepPdfZoom } from "@/lib/pdf/zoom";

type Source = { pdfPath?: string; sha256?: string; remoteUrl?: string | null };

export function pageReference(
	paperPath: string,
	source: Source,
	page: number,
	label: string,
) {
	let target = "";
	if (source.remoteUrl) {
		try {
			const url = new URL(source.remoteUrl);
			if (url.protocol === "https:" || url.protocol === "http:") {
				url.hash = "";
				target = url.href;
			}
		} catch {
			/* Don't turn malformed or unsupported URLs into links. */
		}
	} else {
		const pdf = source.pdfPath ?? canonicalPaperPdfPath(paperPath);
		if (pdf) target = `./${encodeURIComponent(basenameOf(pdf))}`;
	}
	if (!target) return label;
	return `[${label}](${target.replaceAll("(", "%28").replaceAll(")", "%29")}#page=${page})`;
}

export function MobileReaderControls({
	controls,
	canAgent = true,
	source,
	paper,
	onAsk,
	onNote,
	saving,
}: {
	controls: PdfReadingControls;
	canAgent?: boolean;
	source: Source;
	paper: PaperMetadata;
	onAsk: (prompt: string) => void;
	onNote: (text: string) => void;
	saving: boolean;
}) {
	const { t } = useTranslation("mobile");
	const { page, total, selection, closeSelection, zoom, setZoom, search } =
		controls;
	const [panel, setPanel] = useState<"search" | "text" | null>(null);
	const [passage, setPassage] = useState<{ text: string; page: number } | null>(
		null,
	);
	const [selected, setSelected] = useState("");
	const quote = (selection?.copyText ?? selection?.anchor.quote ?? "").trim();
	const location =
		quote && selection ? selection.anchor.page : (passage?.page ?? page);
	const raw = quote || selected;
	const ref = pageReference(
		paper.path,
		source,
		location,
		t("readerExtra.pageLabel", { page: location }),
	);
	const fingerprint = source.sha256 ? ` · SHA-256 \`${source.sha256}\`` : "";
	const excerpt = (text: string) =>
		[
			ref + fingerprint,
			text
				.trim()
				.split(/\r?\n/)
				.map((line) => `> ${line}`)
				.join("\n"),
		].join("\n\n");
	const end = () => {
		if (panel === "search") search.close();
		setPanel(null);
		setPassage(null);
		setSelected("");
		closeSelection();
	};
	const ask = (translate = false) => {
		const text = raw || passage?.text || controls.pageText();
		const prompt = t(
			translate ? "readerExtra.translatePrompt" : "readerExtra.askPrompt",
		);
		onAsk(
			[prompt, paper.title, paper.path, excerpt(text.slice(0, 12000))]
				.filter(Boolean)
				.join("\n\n"),
		);
		end();
	};
	const note = () => {
		onNote(excerpt(raw || passage?.text || ""));
		end();
	};
	const button = "size-11 shrink-0 p-0";
	return (
		<div
			data-pdf-chrome
			className="z-10 shrink-0 border-t bg-background text-sm"
		>
			{panel === "text" && !quote && (
				<div className="border-b p-2">
					<p className="pb-1 text-muted-foreground text-xs">
						{passage?.text ? t("readerExtra.hint") : t("readerExtra.noText")}
					</p>
					{passage?.text && (
						<textarea
							aria-label={t("readerExtra.text")}
							className="h-[min(28dvh,12rem)] w-full resize-none select-text rounded border p-2 text-base"
							readOnly
							value={passage.text}
							onSelect={(e) => {
								const { selectionStart, selectionEnd, value } = e.currentTarget;
								setSelected(value.slice(selectionStart, selectionEnd));
							}}
						/>
					)}
				</div>
			)}
			{quote || panel === "text" ? (
				<div className="flex flex-wrap items-center justify-around">
					<span className="max-w-16 truncate text-xs">
						{t("readerExtra.pageLabel", { page: location })}
					</span>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.copy")}
						disabled={!raw && !passage?.text}
						onClick={() =>
							void copyTextToClipboard(raw || passage?.text || "", {
								successMessage: t("readerExtra.copied"),
								errorMessage: t("readerExtra.copyFail"),
							})
						}
					>
						<Copy />
					</Button>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.translate")}
						disabled={!canAgent || (!raw && !passage?.text)}
						onClick={() => ask(true)}
					>
						<Languages />
					</Button>
					<Button
						variant="ghost"
						className="h-11 gap-1 px-1"
						disabled={saving}
						onClick={note}
					>
						<NotebookPen />
						{t("readerExtra.note")}
					</Button>
					<Button
						className="h-11 gap-1 px-1"
						variant="ghost"
						disabled={!canAgent}
						onClick={() => ask()}
					>
						<MessageCircle />
						{t("readerExtra.ask")}
					</Button>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.close")}
						onClick={end}
					>
						<X />
					</Button>
				</div>
			) : panel === "search" ? (
				<div className="flex items-center gap-1 px-1">
					<input
						type="search"
						value={search.query}
						className="h-11 min-w-0 flex-1 select-text pl-1 text-base"
						aria-label={t("readerExtra.search")}
						placeholder={t("readerExtra.search")}
						onChange={(e) => search.update(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing)
								search.next();
						}}
					/>
					<span className="text-muted-foreground text-xs tabular-nums">
						{search.total ? search.active + 1 : 0}/{search.total}
					</span>
					<Button
						className={button}
						variant="ghost"
						disabled={!search.total}
						aria-label={t("readerExtra.previous")}
						onClick={search.previous}
					>
						<ChevronUp />
					</Button>
					<Button
						className={button}
						variant="ghost"
						disabled={!search.total}
						aria-label={t("readerExtra.next")}
						onClick={search.next}
					>
						<ChevronDown />
					</Button>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.close")}
						onClick={end}
					>
						<X />
					</Button>
				</div>
			) : (
				<div className="flex flex-wrap items-center justify-around px-1">
					<label className="flex h-11 items-center gap-1 text-xs tabular-nums">
						<input
							key={page}
							className="h-10 w-10 select-text rounded border bg-muted text-center text-base"
							inputMode="numeric"
							aria-label={t("readerExtra.page")}
							defaultValue={page}
							onBlur={(e) => {
								const next = Number(e.currentTarget.value);
								if (Number.isInteger(next) && next > 0 && next <= total)
									controls.goToPage(next);
								e.currentTarget.value = String(page);
							}}
							onFocus={(e) => e.currentTarget.select()}
							onKeyDown={(e) => {
								if (e.key === "Enter") e.currentTarget.blur();
							}}
						/>
						/ {total}
					</label>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.zoomOut")}
						onClick={() => setZoom(stepPdfZoom(zoom, -1))}
					>
						<Minus />
					</Button>
					<Button
						variant="ghost"
						className="h-11 px-1 text-xs"
						aria-label={t("readerExtra.fit")}
						onClick={controls.fitWidth}
					>
						{Math.round(zoom * 100)}%
					</Button>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.zoomIn")}
						onClick={() => setZoom(stepPdfZoom(zoom, 1))}
					>
						<Plus />
					</Button>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.search")}
						onClick={() => setPanel("search")}
					>
						<Search />
					</Button>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.text")}
						onClick={() => {
							setPassage({ text: controls.pageText(), page });
							setPanel("text");
						}}
					>
						<TextSelect />
					</Button>
					<Button
						className={button}
						variant="ghost"
						aria-label={t("readerExtra.ask")}
						disabled={!canAgent}
						onClick={() => ask()}
					>
						<MessageCircle />
					</Button>
				</div>
			)}
		</div>
	);
}
