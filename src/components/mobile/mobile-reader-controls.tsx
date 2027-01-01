import { useSearch } from "@embedpdf/plugin-search/react";
import { useZoom } from "@embedpdf/plugin-zoom/react";
import {
	Check,
	ChevronDown,
	ChevronUp,
	Copy,
	Ellipsis,
	Languages,
	LoaderCircle,
	MessageCircle,
	Minus,
	MoveHorizontal,
	NotebookPen,
	Plus,
	Search,
	TextSelect,
	X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import type { PdfReadingControls } from "@/components/viewer/pdf/types";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import type { PaperMetadata } from "@/lib/paper/types";
import { PDF_ZOOM_MAX, PDF_ZOOM_MIN, stepPdfZoom } from "@/lib/pdf/zoom";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { OVERLAY_PRIORITY } from "@/lib/shell/overlay-stack";
import { useReaderPosition } from "./mobile-reader-position";
import {
	type MobileReaderSource,
	noteExcerpt,
	pageReference,
	type ReaderPdf,
} from "./reader-source";

const iconButton =
	"size-[clamp(44px,2.75rem,14vw)] min-h-[44px] min-w-[44px] rounded-full p-0 [&_svg]:size-5";
const row =
	"mx-auto flex w-full max-w-xl items-center justify-between px-2 py-1";
const focusSearch = (field: HTMLInputElement | null) =>
	field?.focus({ preventScroll: true });
const maxQuoteLength = 12000;

function PageField({ page, total, goToPage }: PdfReadingControls) {
	const { t } = useTranslation("mobile");
	const [value, setValue] = useState<string | null>(null);
	const next = Number(value);
	const invalid =
		value !== null && (!Number.isInteger(next) || next < 1 || next > total);
	return (
		<label className="flex min-w-0 items-center gap-2 text-muted-foreground text-sm tabular-nums">
			<input
				className="h-11 w-14 select-text rounded-xl bg-muted/70 text-center text-base text-foreground aria-invalid:ring-1 aria-invalid:ring-destructive"
				inputMode="numeric"
				enterKeyHint="go"
				aria-label={t("readerExtra.page")}
				aria-invalid={invalid}
				value={value ?? String(page)}
				onChange={(e) => setValue(e.currentTarget.value)}
				onBlur={() => {
					if (value !== null && !invalid) goToPage(next);
					setValue(null);
				}}
				onFocus={(e) => e.currentTarget.select()}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.nativeEvent.isComposing && !invalid)
						e.currentTarget.blur();
				}}
			/>
			<span className="truncate">{invalid ? `1–${total}` : `/ ${total}`}</span>
		</label>
	);
}

function FindBar({
	docId,
	search,
	close,
}: {
	docId: string;
	search: PdfReadingControls["search"];
	close: () => void;
}) {
	const { t } = useTranslation("mobile");
	const { state } = useSearch(docId);
	const query = search.query.trim();
	const pending = !!query && (state.loading || state.query !== query);
	const hasResults = !!query && !pending && search.total > 0;
	return (
		<div className={row}>
			<div className="flex min-w-0 flex-1 items-center gap-1 rounded-xl bg-muted/70 px-2">
				<input
					ref={focusSearch}
					type="search"
					value={search.query}
					className="h-11 min-w-0 flex-1 select-text bg-transparent text-base"
					aria-label={t("readerExtra.search")}
					placeholder={t("readerExtra.search")}
					onChange={(e) => search.update(e.target.value)}
					onKeyDown={(e) => {
						if (e.nativeEvent.isComposing) return;
						if (e.key === "Escape") close();
						if (e.key === "Enter" && hasResults)
							e.shiftKey ? search.previous() : search.next();
					}}
				/>
				<span
					role="status"
					className="max-w-[55%] truncate text-muted-foreground text-xs tabular-nums"
				>
					{query &&
						(pending ? (
							<LoaderCircle
								aria-label={t("readerDesign.searching")}
								className="size-4 motion-safe:animate-spin"
							/>
						) : hasResults ? (
							`${search.active + 1}/${search.total}`
						) : (
							t("readerDesign.noResults")
						))}
				</span>
			</div>
			<Button
				className={iconButton}
				variant="ghost"
				disabled={!hasResults}
				aria-label={t("readerExtra.previous")}
				onClick={search.previous}
			>
				<ChevronUp />
			</Button>
			<Button
				className={iconButton}
				variant="ghost"
				disabled={!hasResults}
				aria-label={t("readerExtra.next")}
				onClick={search.next}
			>
				<ChevronDown />
			</Button>
			<Button
				className={iconButton}
				variant="ghost"
				aria-label={t("readerExtra.close")}
				onClick={close}
			>
				<X />
			</Button>
		</div>
	);
}

export function MobileReaderControls({
	active,
	controls,
	docId,
	paperKey,
	canAgent = true,
	source,
	paper,
	onAsk,
	onNote,
	onBlockSwipe,
	saving,
}: {
	active: boolean;
	controls: PdfReadingControls;
	docId: string;
	paperKey: string;
	canAgent?: boolean;
	source: ReaderPdf;
	paper: PaperMetadata;
	onAsk: (prompt: string, source: MobileReaderSource) => void;
	onNote: (text: string) => void;
	onBlockSwipe: (block: boolean) => void;
	saving: boolean;
}) {
	const { t } = useTranslation("mobile");
	const { page, selection, closeSelection, zoom, setZoom, search } = controls;
	const { state: zoomState } = useZoom(docId);
	const savePosition = useReaderPosition(docId, paperKey, source.sha256);
	const [more, setMore] = useState(false);
	const [finding, setFinding] = useState(false);
	const [passage, setPassage] = useState<{ text: string; page: number } | null>(
		null,
	);
	const [selected, setSelected] = useState("");
	const [copied, setCopied] = useState(false);
	const quote = (selection?.copyText ?? selection?.anchor.quote ?? "").trim();
	const location =
		quote && selection ? selection.anchor.page : (passage?.page ?? page);
	const label = t("readerExtra.pageLabel", { page: location });
	const reference = pageReference(paper.path, source, location, label);
	const text = quote || selected || passage?.text || "";
	const block = !!(
		quote ||
		passage ||
		finding ||
		typeof zoomState.zoomLevel === "number"
	);
	useEffect(() => {
		onBlockSwipe(block);
		return () => onBlockSwipe(false);
	}, [block, onBlockSwipe]);
	useEffect(() => {
		if (!copied) return;
		const timeout = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timeout);
	}, [copied]);
	const end = () => {
		if (finding) search.close();
		setFinding(false);
		setPassage(null);
		setSelected("");
		setCopied(false);
		closeSelection();
	};
	useOverlayRegistration(
		"mobile-reader-selection",
		active && Boolean(finding || quote || passage),
		end,
		{ priority: OVERLAY_PRIORITY.control },
	);
	useOverlayRegistration("mobile-reader-more", active && more, () =>
		setMore(false),
	);
	const ask = (translate = false) => {
		const body = (passage || quote ? text : controls.pageText()).trim();
		savePosition.current();
		setMore(false);
		onAsk(
			t(translate ? "readerExtra.translatePrompt" : "readerExtra.askPrompt"),
			{
				title: paper.title,
				path: paper.path,
				page: location,
				reference,
				sha256: source.sha256,
				text: body.slice(0, maxQuoteLength),
				truncated: body.length > maxQuoteLength,
			},
		);
	};
	return (
		<div
			data-no-swipe
			data-pdf-chrome
			className="z-10 shrink-0 border-(--hairline) border-t bg-background text-sm shadow-[0_-4px_16px_rgb(0_0_0/0.04)]"
		>
			{passage && !quote && (
				<div className="mx-auto max-w-xl px-4 pt-3">
					<p className="pb-2 text-muted-foreground text-sm">
						{passage.text ? t("readerExtra.hint") : t("readerExtra.noText")}
					</p>
					{passage.text && (
						<textarea
							aria-label={t("readerExtra.text")}
							className="block h-[min(24dvh,12rem)] w-full resize-none select-text rounded-xl bg-muted/60 p-3 text-base leading-relaxed"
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
			{quote || passage ? (
				<div className={row}>
					<span className="min-w-0 truncate text-muted-foreground text-sm tabular-nums">
						{label}
					</span>
					<Button
						className={iconButton}
						variant="ghost"
						aria-label={t(copied ? "readerExtra.copied" : "readerExtra.copy")}
						disabled={!text}
						onClick={async () =>
							setCopied(
								await copyTextToClipboard(text, {
									errorMessage: t("readerExtra.copyFail"),
								}),
							)
						}
					>
						{copied ? <Check /> : <Copy />}
					</Button>
					<Button
						className={iconButton}
						variant="ghost"
						aria-label={t("readerExtra.translate")}
						disabled={!canAgent || !text}
						onClick={() => ask(true)}
					>
						<Languages />
					</Button>
					<Button
						className={iconButton}
						variant="ghost"
						aria-label={t("readerExtra.note")}
						disabled={saving}
						onClick={() => {
							onNote(noteExcerpt(reference, text, source.sha256));
							end();
						}}
					>
						<NotebookPen />
					</Button>
					<Button
						className={iconButton}
						variant="ghost"
						aria-label={t("readerExtra.ask")}
						disabled={!canAgent}
						onClick={() => ask()}
					>
						<MessageCircle />
					</Button>
					<Button
						className={iconButton}
						variant="ghost"
						aria-label={t("readerExtra.close")}
						onClick={end}
					>
						<X />
					</Button>
				</div>
			) : finding ? (
				<FindBar docId={docId} search={search} close={end} />
			) : (
				<div className={row}>
					<PageField {...controls} />
					<Button
						className={iconButton}
						variant="ghost"
						aria-label={t("readerExtra.search")}
						onClick={() => setFinding(true)}
					>
						<Search />
					</Button>
					<Button
						className={iconButton}
						variant="ghost"
						aria-label={t("readerExtra.text")}
						onClick={() => setPassage({ text: controls.pageText(), page })}
					>
						<TextSelect />
					</Button>
					<Popover open={more} onOpenChange={setMore}>
						<PopoverTrigger asChild>
							<Button
								variant="ghost"
								className={iconButton}
								aria-label={t("readerDesign.more")}
							>
								<Ellipsis />
							</Button>
						</PopoverTrigger>
						<PopoverContent
							data-pdf-chrome
							data-no-swipe
							side="top"
							align="end"
							collisionPadding={10}
							className="max-h-[var(--radix-popover-content-available-height)] w-[min(85vw,16rem)] gap-1 overflow-y-auto rounded-2xl p-2 motion-reduce:animate-none"
						>
							<div className="flex items-center justify-between rounded-xl bg-muted/70">
								<Button
									className={iconButton}
									variant="ghost"
									aria-label={t("readerExtra.zoomOut")}
									disabled={zoom <= PDF_ZOOM_MIN}
									onClick={() => setZoom(stepPdfZoom(zoom, -1))}
								>
									<Minus />
								</Button>
								<span className="font-medium text-base tabular-nums">
									{Math.round(zoom * 100)}%
								</span>
								<Button
									className={iconButton}
									variant="ghost"
									aria-label={t("readerExtra.zoomIn")}
									disabled={zoom >= PDF_ZOOM_MAX}
									onClick={() => setZoom(stepPdfZoom(zoom, 1))}
								>
									<Plus />
								</Button>
							</div>
							<Button
								variant="ghost"
								className="h-11 justify-start gap-3"
								onClick={() => {
									controls.fitWidth();
									setMore(false);
								}}
							>
								<MoveHorizontal />
								{t("readerExtra.fit")}
							</Button>
							<Button
								variant="ghost"
								className="h-11 justify-start gap-3"
								disabled={!canAgent}
								onClick={() => ask()}
							>
								<MessageCircle />
								{t("readerExtra.ask")} · {label}
							</Button>
						</PopoverContent>
					</Popover>
				</div>
			)}
		</div>
	);
}
