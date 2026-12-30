import {
	BookOpen,
	Download,
	FileText,
	Languages,
	LoaderCircle,
	X,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PaperTitle } from "@/components/paper/paper-title";
import { MathText } from "@/components/shared/math-text";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { formatAuthors } from "@/lib/graph";
import { loadLibraryThumbnail } from "@/lib/pdf/library-thumbnail";
import { notifyError } from "@/lib/platform/notify";
import { runTranslate } from "@/lib/translate";
import { joinVaultPath } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

export interface RelatedPaperItem {
	id: string;
	title: string;
	subtitle?: string;
	onClick: () => void;
	onOpen?: () => void;
}

export interface GraphPaperCoverCardProps {
	paperId?: string;
	title: string;
	authors: readonly string[];
	year?: number | null;
	venue?: string | null;
	abstract?: string | null;
	citationCount: number | null;
	vaultPath?: string | null;
	paperFolderRelPath?: string | null;
	isExternal?: boolean;
	statusLabel?: string;
	extraStats?: ReactNode;
	onOpenPdf?: () => void;
	openPdfLabel?: string;
	onOpenNotes?: () => void;
	openNotesLabel?: string;
	onImport?: () => void;
	importLabel?: string;
	importing?: boolean;
	importDisabled?: boolean;
	onClose: () => void;
	closeLabel: string;
	citedLabel: string;
	relatedTitle: string;
	relatedPapers: readonly RelatedPaperItem[];
}

function CoverActionButton({
	label,
	onClick,
	disabled,
	children,
}: {
	label: string;
	onClick?: () => void;
	disabled?: boolean;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					type="button"
					aria-label={label}
					disabled={disabled}
					onClick={onClick}
					className="apple-press flex size-7 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-black/55 text-white/95 backdrop-blur-md transition-colors hover:bg-black/75 disabled:cursor-not-allowed disabled:opacity-50"
				>
					{children}
				</button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
}

export function GraphPaperCoverCard({
	paperId,
	title,
	authors,
	year = null,
	venue,
	abstract,
	citationCount,
	vaultPath,
	paperFolderRelPath,
	isExternal = false,
	statusLabel,
	extraStats,
	onOpenPdf,
	openPdfLabel = "Open",
	onOpenNotes,
	openNotesLabel = "Notes",
	onImport,
	importLabel = "Import",
	importing = false,
	importDisabled = false,
	onClose,
	closeLabel,
	citedLabel,
	relatedTitle,
	relatedPapers,
}: GraphPaperCoverCardProps) {
	const { t } = useTranslation("app");
	const [coverUrl, setCoverUrl] = useState<string | null>(null);
	const [translation, setTranslation] = useState<string | null>(null);
	const [showTranslation, setShowTranslation] = useState(false);
	const [translating, setTranslating] = useState(false);
	const translateSeqRef = useRef(0);
	const mountedRef = useRef(true);

	const trimmedAbstract = abstract?.trim() ?? "";

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		void paperId;
		void trimmedAbstract;
		translateSeqRef.current += 1;
		setTranslation(null);
		setShowTranslation(false);
		setTranslating(false);
	}, [paperId, trimmedAbstract]);

	async function handleTranslateAbstract() {
		if (!trimmedAbstract || translating) return;
		if (translation !== null) {
			setShowTranslation((prev) => !prev);
			return;
		}
		const seq = ++translateSeqRef.current;
		setTranslating(true);
		try {
			const result = await runTranslate({
				text: trimmedAbstract,
				context: {
					surface: "graph-paper-card",
					paperId,
				},
			});
			if (!mountedRef.current || translateSeqRef.current !== seq) return;
			setTranslation(result);
			setShowTranslation(true);
		} catch (error) {
			if (mountedRef.current && translateSeqRef.current === seq) {
				notifyError(errorText(error));
			}
		} finally {
			if (mountedRef.current && translateSeqRef.current === seq) {
				setTranslating(false);
			}
		}
	}

	const canLoadCover =
		!isExternal &&
		Boolean(vaultPath) &&
		!isRemoteVaultHandle(vaultPath) &&
		Boolean(paperFolderRelPath);

	useEffect(() => {
		setCoverUrl(null);
		if (!canLoadCover || !vaultPath || !paperFolderRelPath) return;

		const controller = new AbortController();
		let objectUrl: string | null = null;
		const fullPath = joinVaultPath(vaultPath, paperFolderRelPath);

		void loadLibraryThumbnail(fullPath, controller.signal).then((cover) => {
			if (!cover || controller.signal.aborted) return;
			objectUrl = URL.createObjectURL(cover);
			setCoverUrl(objectUrl);
		});

		return () => {
			controller.abort();
			if (objectUrl) {
				URL.revokeObjectURL(objectUrl);
			}
		};
	}, [canLoadCover, vaultPath, paperFolderRelPath]);

	const authorsText = formatAuthors(authors);
	const visibleRelated = relatedPapers.slice(0, 3);

	return (
		<div className="flex flex-col">
			{/* Top Cover Banner */}
			<div
				className={cn(
					"relative h-56 w-full shrink-0 select-none overflow-hidden",
					isExternal
						? "bg-gradient-to-br from-slate-800 via-slate-900 to-zinc-950"
						: "bg-gradient-to-br from-slate-800 via-blue-950/85 to-slate-950",
				)}
			>
				{/* Typographic fallback texture when no PDF cover is rendered */}
				{!coverUrl ? (
					<div
						aria-hidden
						className="pointer-events-none absolute inset-0 flex flex-col justify-between p-3.5"
						style={{
							backgroundImage:
								"radial-gradient(rgba(255,255,255,0.09) 1px, transparent 1px)",
							backgroundSize: "14px 14px",
						}}
					>
						<div className="mt-8 flex items-center gap-2 text-white/20">
							<FileText className="size-8 stroke-[1.2]" />
							{(venue || year) && (
								<span className="truncate font-mono text-caption uppercase tracking-caps">
									{[venue, year].filter(Boolean).join(" · ")}
								</span>
							)}
						</div>
					</div>
				) : (
					<img
						src={coverUrl}
						alt=""
						draggable={false}
						className="pointer-events-none absolute inset-0 h-full w-full bg-white object-cover object-top"
					/>
				)}

				{/* Bottom dark gradient overlay for crisp title contrast */}
				<div
					aria-hidden
					className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/88 via-black/42 to-black/15"
				/>

				{/* Top-left citation count pill (or external status badge when unimported) */}
				{citationCount !== null ? (
					<div className="absolute top-2.5 left-2.5 z-10 flex items-center gap-1.5 rounded-full border border-white/15 bg-black/55 px-2.5 py-0.5 font-medium text-micro text-white/95 tabular-nums backdrop-blur-md">
						<span className="text-white/75">{citedLabel}</span>
						<span>{citationCount.toLocaleString()}</span>
					</div>
				) : isExternal && statusLabel ? (
					<div className="absolute top-2.5 left-2.5 z-10 flex max-w-[140px] items-center gap-1.5 rounded-full border border-white/15 bg-black/50 px-2 py-0.5 font-medium text-micro text-white/90 backdrop-blur-md">
						<span
							aria-hidden
							className="size-1.5 shrink-0 rounded-full border border-white/75 border-dashed"
						/>
						<span className="truncate">{statusLabel}</span>
					</div>
				) : null}

				{/* Top-right floating action buttons */}
				<TooltipProvider delayDuration={300}>
					<div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1">
						{!isExternal ? (
							<>
								{onOpenPdf ? (
									<CoverActionButton label={openPdfLabel} onClick={onOpenPdf}>
										<BookOpen className="size-3.5" aria-hidden />
									</CoverActionButton>
								) : null}
								{onOpenNotes ? (
									<CoverActionButton
										label={openNotesLabel}
										onClick={onOpenNotes}
									>
										<FileText className="size-3.5" aria-hidden />
									</CoverActionButton>
								) : null}
							</>
						) : onImport ? (
							<CoverActionButton
								label={importLabel}
								onClick={onImport}
								disabled={importing || importDisabled}
							>
								{importing ? (
									<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
								) : (
									<Download className="size-3.5" aria-hidden />
								)}
							</CoverActionButton>
						) : null}

						<CoverActionButton label={closeLabel} onClick={onClose}>
							<X className="size-3.5" aria-hidden />
						</CoverActionButton>
					</div>
				</TooltipProvider>

				{/* Paper title over bottom gradient */}
				<div className="absolute inset-x-0 bottom-0 px-3.5 pt-7 pb-3">
					<h3 className="line-clamp-3 font-semibold text-[13.5px] text-white leading-snug tracking-tight drop-shadow-sm [overflow-wrap:anywhere]">
						<PaperTitle text={title} title="" />
					</h3>
				</div>
			</div>

			{/* Metadata, Abstract + Translation, and Top 3 Related Papers */}
			<div className="space-y-3 p-3.5 text-xs">
				{authorsText ? (
					<p
						className="line-clamp-2 text-muted-foreground leading-relaxed"
						title={authorsText}
					>
						{authorsText}
					</p>
				) : null}

				{extraStats ? (
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
						{extraStats}
					</div>
				) : null}

				{trimmedAbstract ? (
					<div className="space-y-1.5">
						<div className="flex items-center justify-between gap-2">
							<h4 className="font-semibold text-caption text-muted-foreground tracking-label">
								{t("sidebarGraph.abstract")}
							</h4>
							<button
								type="button"
								disabled={translating}
								onClick={() => void handleTranslateAbstract()}
								className={cn(
									"apple-press inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60",
									showTranslation &&
										translation !== null &&
										"bg-muted/70 text-foreground",
								)}
							>
								{translating ? (
									<LoaderCircle className="size-3 animate-spin" aria-hidden />
								) : (
									<Languages className="size-3" aria-hidden />
								)}
								<span>
									{translating
										? t("sidebarGraph.translatingAbstract")
										: showTranslation && translation !== null
											? t("sidebarGraph.showOriginalAbstract")
											: translation !== null
												? t("sidebarGraph.showTranslatedAbstract")
												: t("sidebarGraph.translateAbstract")}
								</span>
							</button>
						</div>
						<p className="whitespace-pre-wrap text-caption text-muted-foreground leading-relaxed">
							<MathText
								prose
								text={
									showTranslation && translation !== null
										? translation
										: trimmedAbstract
								}
								title=""
							/>
						</p>
					</div>
				) : null}

				{visibleRelated.length > 0 ? (
					<div className="pt-1">
						<h4 className="font-semibold text-caption text-muted-foreground tracking-label">
							{relatedTitle}
						</h4>
						<TooltipProvider delayDuration={300}>
							<div className="mt-1.5 space-y-1.5">
								{visibleRelated.map((peer) => (
									<div
										key={peer.id}
										className="flex items-center gap-2 rounded-lg border border-(--hairline) bg-muted/25 px-2.5 py-1.5 transition-colors hover:border-(--hairline-strong) hover:bg-muted/65"
									>
										<button
											type="button"
											title={peer.title}
											onClick={peer.onClick}
											className="apple-press min-w-0 flex-1 cursor-pointer text-left"
										>
											<PaperTitle
												text={peer.title}
												className="line-clamp-2 block font-medium text-foreground text-xs"
												title=""
											/>
											{peer.subtitle ? (
												<span className="block truncate text-micro text-muted-foreground">
													{peer.subtitle}
												</span>
											) : null}
										</button>
										{peer.onOpen ? (
											<Tooltip>
												<TooltipTrigger asChild>
													<button
														type="button"
														aria-label={openPdfLabel}
														onClick={peer.onOpen}
														className="apple-press flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground"
													>
														<BookOpen className="size-3.5" aria-hidden />
													</button>
												</TooltipTrigger>
												<TooltipContent side="left">
													{openPdfLabel}
												</TooltipContent>
											</Tooltip>
										) : null}
									</div>
								))}
							</div>
						</TooltipProvider>
					</div>
				) : null}
			</div>
		</div>
	);
}
