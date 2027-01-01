import {
	ArrowUpRight,
	BookCheck,
	BookMarked,
	Import,
	LoaderCircle,
	RefreshCw,
	Search,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { PaneHeader } from "@/components/shell/pane-header";
import { Button } from "@/components/ui/button";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "@/components/ui/input-group";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { CitationImportPopover } from "@/components/viewer/citation-import-menu";
import {
	PanelCardActions,
	PanelCardButton,
	PanelEmptyState,
} from "@/components/viewer/panels/panel-primitives";
import { useCitationImport } from "@/hooks/use-citation-import";
import {
	broadcastPaperRefsSidecar,
	usePaperRefsSidecar,
} from "@/hooks/use-paper-refs-sidecar";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import { invalidateCitationExtrasCache } from "@/lib/paper/citation-extras";
import {
	type Citation,
	citationExternalUrl,
	citationImportIdentifier,
	paperRefsParse,
} from "@/lib/paper/refs";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault/path";
import { openPaper } from "@/lib/workspace/actions";
import { openWebLink } from "@/lib/workspace/open-web-link";

type ReferencesPanelProps = {
	vaultPath: string | null;
	/** Vault-relative paper folder of the active document; null = not a paper. */
	paperPath: string | null;
	className?: string;
	/** Hide the pane header for use inside a floating PDF panel. */
	compact?: boolean;
};

/**
 * Lowercase filter haystack for one citation. Joins `citation.raw` (the full
 * BibTeX/bbl source), so build it once per sidecar instead of per keystroke.
 */
function citationFilterHaystack(citation: Citation): string {
	const m = citation.metadata;
	return [
		citation.display,
		citation.rawKey,
		citation.raw,
		m.title,
		m.venue,
		m.doi,
		m.arxivId,
		m.year != null ? String(m.year) : undefined,
		...(m.authors ?? []),
	]
		.filter(Boolean)
		.join(" ")
		.toLowerCase();
}

function ReferenceRowCard({
	citation,
	ordinal,
	importing,
	folders,
	lastImportParentDir,
	onOpenMatched,
	onImport,
}: {
	citation: Citation;
	ordinal: number;
	importing: boolean;
	folders: string[];
	lastImportParentDir: string;
	onOpenMatched: (citation: Citation) => void;
	onImport: (citation: Citation, parentDir: string) => void;
}) {
	const { t } = useTranslation("viewer");
	const m = citation.metadata;
	const matched = Boolean(citation.localMatch);
	const link = citationExternalUrl(citation);
	const importable = !matched && citationImportIdentifier(citation) != null;

	const metaParts = [
		m.authors?.length
			? m.authors.length > 1
				? `${m.authors[0]} et al.`
				: m.authors[0]
			: null,
		m.year != null ? String(m.year) : null,
		m.venue || null,
	].filter(Boolean) as string[];

	const body = (
		<>
			<div className="flex flex-wrap items-center gap-1.5 pr-12">
				<span className="shrink-0 rounded-chip bg-muted/85 px-1.5 py-0.5 font-mono text-micro leading-none font-medium text-muted-foreground tabular-nums">
					{citation.display ?? `[${ordinal}]`}
				</span>
				{matched ? (
					<TooltipProvider delayDuration={300}>
						<Tooltip>
							<TooltipTrigger asChild>
								<span
									role="img"
									className="inline-flex items-center text-success-ink"
									aria-label={t("references.inLibrary")}
								>
									<BookCheck className="size-3.5 shrink-0" aria-hidden />
								</span>
							</TooltipTrigger>
							<TooltipContent side="bottom">
								{t("references.inLibrary")}
							</TooltipContent>
						</Tooltip>
					</TooltipProvider>
				) : null}
			</div>
			<p
				className={cn(
					"mt-1.5 line-clamp-2 text-[13px] font-medium leading-snug",
					m.title ? "text-foreground" : "text-muted-foreground",
				)}
			>
				{m.title ?? citation.raw ?? citation.rawKey ?? citation.id}
			</p>
			{metaParts.length > 0 ? (
				<p className="mt-0.5 truncate text-caption leading-4 text-muted-foreground">
					{metaParts.join(" · ")}
				</p>
			) : null}
		</>
	);

	return (
		<div className="group relative rounded-card border border-(--hairline) bg-(--surface-card-inset) px-2.5 py-2 transition-all hover:border-(--hairline-strong) hover:bg-card hover:shadow-raised">
			{matched ? (
				<PanelCardButton onActivate={() => onOpenMatched(citation)}>
					{body}
				</PanelCardButton>
			) : (
				<div className="block w-full rounded-md text-left">{body}</div>
			)}

			{importable || link ? (
				<PanelCardActions className="top-1.5 right-1.5">
					{importable ? (
						<CitationImportPopover
							citationId={citation.id}
							folders={folders}
							lastImportParentDir={lastImportParentDir}
							importing={importing}
							onImport={(folder) => onImport(citation, folder)}
						>
							<QuietIconButton
								aria-label={t("references.import")}
								disabled={importing}
							>
								{importing ? (
									<LoaderCircle className="size-3.5 animate-spin" />
								) : (
									<Import className="size-3.5" />
								)}
							</QuietIconButton>
						</CitationImportPopover>
					) : null}
					{link ? (
						<TooltipProvider delayDuration={250}>
							<Tooltip>
								<TooltipTrigger asChild>
									<QuietIconButton
										aria-label={t("references.openLink")}
										onClick={(event) => openWebLink(link, event)}
									>
										<ArrowUpRight className="size-3.5" />
									</QuietIconButton>
								</TooltipTrigger>
								<TooltipContent side="bottom">
									{t("references.openLink")}
								</TooltipContent>
							</Tooltip>
						</TooltipProvider>
					) : null}
				</PanelCardActions>
			) : null}
		</div>
	);
}

/**
 * Paper-reading references browser: lists parsed references, highlights
 * library matches, supports one-click library import and external links.
 */
export function ReferencesPanel({
	vaultPath,
	paperPath,
	className,
	compact,
}: ReferencesPanelProps) {
	const { t } = useTranslation("viewer");
	const { sidecar, loading, setSidecar } = usePaperRefsSidecar(
		vaultPath,
		paperPath,
	);
	const [parsing, setParsing] = useState(false);
	const [filter, setFilter] = useState("");
	const paperPathRef = useRef(paperPath);
	paperPathRef.current = paperPath;

	const { folders, lastImportParentDir, importingId, importCitation } =
		useCitationImport(vaultPath, paperPath, setSidecar);

	useEffect(() => {
		void paperPath;
		setFilter("");
	}, [paperPath]);

	const runParse = useCallback(
		async (force: boolean) => {
			if (!vaultPath || !paperPath) return;
			setParsing(true);
			try {
				const parsed = await paperRefsParse(vaultPath, paperPath, force);
				invalidateCitationExtrasCache();
				broadcastPaperRefsSidecar(vaultPath, paperPath, parsed);
				if (paperPathRef.current === paperPath) {
					setSidecar(parsed);
				}
				const count = parsed.citations.length;
				if (count === 0) {
					notifySuccess(t("references.parseDoneEmpty"), {
						id: "paper-refs-parse",
					});
				} else {
					notifySuccess(t("references.parseDone", { count }), {
						id: "paper-refs-parse",
						description: t("references.parseDoneMode", {
							mode: parsed.source.mode,
						}),
					});
				}
			} catch (error) {
				notifyError(t("references.parseFailed"), {
					description: errorText(error),
				});
			} finally {
				setParsing(false);
			}
		},
		[vaultPath, paperPath, t, setSidecar],
	);

	const openMatched = useCallback(
		(citation: Citation) => {
			if (!vaultPath || !citation.localMatch) return;
			openPaper(joinVaultPath(vaultPath, citation.localMatch.paperPath));
		},
		[vaultPath],
	);

	const citations = sidecar?.citations ?? [];
	const needle = filter.trim().toLowerCase();
	const haystacks = useMemo(
		() => citations.map(citationFilterHaystack),
		[citations],
	);
	const rows = useMemo(
		() =>
			citations.map((citation, index) => ({ citation, ordinal: index + 1 })),
		[citations],
	);
	const visible = useMemo(
		() =>
			needle
				? rows.filter((_, index) => haystacks[index].includes(needle))
				: rows,
		[rows, haystacks, needle],
	);

	const headerActions =
		paperPath && sidecar ? (
			<TooltipProvider delayDuration={250}>
				<Tooltip>
					<TooltipTrigger asChild>
						<QuietIconButton
							aria-label={t("references.reparse")}
							disabled={parsing}
							onClick={() => void runParse(true)}
						>
							<RefreshCw
								className={cn("size-3.5", parsing && "animate-spin")}
								aria-hidden
							/>
						</QuietIconButton>
					</TooltipTrigger>
					<TooltipContent side="bottom" className="max-w-64 text-xs">
						{t("references.reparseTooltip")}
					</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		) : null;

	const listBody = !paperPath ? (
		<PanelEmptyState
			icon={<BookMarked className="size-5" aria-hidden />}
			text={t("references.noPaper")}
		/>
	) : loading ? (
		<div className="flex min-h-0 flex-1 items-center justify-center">
			<LoaderCircle
				className="size-4 animate-spin text-muted-foreground"
				aria-hidden
			/>
		</div>
	) : !sidecar || citations.length === 0 ? (
		<PanelEmptyState
			icon={<BookMarked className="size-5" aria-hidden />}
			text={sidecar ? t("references.emptyParsed") : t("references.empty")}
		>
			<Button
				type="button"
				variant="outline"
				size="sm"
				disabled={parsing}
				onClick={() => void runParse(Boolean(sidecar))}
			>
				{parsing ? (
					<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
				) : null}
				{t("references.parse")}
			</Button>
		</PanelEmptyState>
	) : (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex items-center gap-1.5 border-(--hairline) border-b px-2 py-1.5">
				<InputGroup className="h-7 border-(--hairline) bg-card shadow-xs">
					<InputGroupAddon>
						<Search className="size-3.5" aria-hidden />
					</InputGroupAddon>
					<InputGroupInput
						value={filter}
						onChange={(e) => setFilter(e.target.value)}
						placeholder={t("references.filterPlaceholder")}
						aria-label={t("references.filterPlaceholder")}
						spellCheck={false}
						className="h-full pr-1 text-xs"
					/>
					{filter ? (
						<InputGroupAddon align="inline-end" className="pr-1">
							<InputGroupButton
								size="icon-xs"
								aria-label={t("references.clearFilter")}
								onClick={() => setFilter("")}
								className="text-muted-foreground hover:text-foreground"
							>
								<X className="size-3" aria-hidden />
							</InputGroupButton>
						</InputGroupAddon>
					) : null}
				</InputGroup>
			</div>

			{parsing ? (
				<div
					className="mx-2 mt-2 flex items-center gap-1.5 rounded-card border border-brand-border bg-brand-surface px-2.5 py-2 text-caption leading-4"
					role="status"
					aria-live="polite"
				>
					<LoaderCircle
						className="size-3 shrink-0 animate-spin text-brand-ink"
						aria-hidden
					/>
					<span className="truncate font-medium text-foreground/90">
						{t("references.parsing")}
					</span>
				</div>
			) : null}

			<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto p-2">
				{visible.length === 0 ? (
					<p className="px-2 py-8 text-center text-xs text-muted-foreground">
						{t("references.noFilterMatch")}
					</p>
				) : (
					<ul className="space-y-1.5">
						{visible.map(({ citation, ordinal }) => (
							<li key={citation.id}>
								<ReferenceRowCard
									citation={citation}
									ordinal={ordinal}
									importing={importingId === citation.id}
									folders={folders}
									lastImportParentDir={lastImportParentDir}
									onOpenMatched={openMatched}
									onImport={importCitation}
								/>
							</li>
						))}
					</ul>
				)}
			</div>
		</div>
	);

	return (
		<section
			className={cn("flex h-full min-h-0 flex-col overflow-hidden", className)}
			aria-label={t("references.panelAria")}
		>
			{compact ? (
				<div className="flex items-center justify-between gap-1 border-(--hairline) border-b px-2.5 py-1.5">
					<span className="truncate font-medium text-xs text-foreground/85">
						{t("references.title")}
					</span>
					<span className="flex shrink-0 items-center gap-0.5">
						{headerActions}
					</span>
				</div>
			) : (
				<PaneHeader trailing={headerActions}>
					<BookMarked className="size-4 text-muted-foreground" aria-hidden />
					<span className="font-medium text-sm">{t("references.title")}</span>
				</PaneHeader>
			)}

			{listBody}
		</section>
	);
}
