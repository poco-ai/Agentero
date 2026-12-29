/**
 * Sent-message view of composer chips and annotation snapshots.
 * The ACP body is plain text; this redraws the chips from the stored draft.
 */
import { Sparkles, Terminal } from "lucide-react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { ContextPathIcon } from "@/components/agent/context-path-icon";
import {
	CHIP_TOOLTIP_CONTENT_CLASS,
	CHIP_TOOLTIP_DELAY_MS,
	CHIP_TOOLTIP_DESCRIPTION_CLASS,
	CHIP_TOOLTIP_ICON_CLASS,
	SENT_MESSAGE_CHIP_CLASS,
} from "@/components/agent/reference-chip-style";
import {
	SentAnnotationChip,
	SentImageChip,
	selectionSnapshot,
} from "@/components/agent/sent-annotation-chip";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useVaultStore } from "@/hooks/use-app-stores";
import { planAnnotationRefs } from "@/lib/agent/annotation-prompt";
import type { AnnotationSnapshot } from "@/lib/agent/annotation-snapshot";
import type { PromptImage } from "@/lib/agent/api";
import { browserSourceLabel } from "@/lib/agent/browser-reference";
import type { ChatVisualAnnotation } from "@/lib/agent/chat-state";
import {
	commandInvocationLabel,
	commandPrefix,
	displaySkillName,
	parseInlineTokenParts,
} from "@/lib/agent/composer-inline-tokens";
import { toPathSet } from "@/lib/agent/context-path-icon";
import {
	isPlazaMentionPath,
	lookupPlazaMention,
	plazaMentionTitle,
} from "@/lib/agent/plaza-mention";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";

function ChipShell({
	label,
	title,
	description,
	ariaLabel,
	prefix,
	tooltipIcon,
	onOpen,
}: {
	label: string;
	title: string;
	description?: string;
	ariaLabel?: string;
	prefix: ReactNode;
	tooltipIcon: ReactNode;
	onOpen?: () => void;
}) {
	const chip = onOpen ? (
		<button
			type="button"
			data-composer-chip="true"
			className={cn(SENT_MESSAGE_CHIP_CLASS, "cursor-pointer")}
			aria-label={ariaLabel || title || label}
			onClick={onOpen}
		>
			{prefix}
			<span className="min-w-0 truncate">{label}</span>
		</button>
	) : (
		<span
			data-composer-chip="true"
			className={cn(SENT_MESSAGE_CHIP_CLASS, "focus-visible:outline-ring")}
		>
			{prefix}
			<span className="min-w-0 truncate">{label}</span>
		</span>
	);
	if (!title) return chip;
	const trimmedDescription = description?.trim();
	return (
		<Tooltip>
			<TooltipTrigger asChild tabIndex={onOpen ? undefined : 0}>
				{chip}
			</TooltipTrigger>
			<TooltipContent
				side="top"
				sideOffset={6}
				hideArrow
				className={cn("block", CHIP_TOOLTIP_CONTENT_CLASS)}
			>
				<div className="flex items-center gap-1.5">
					{tooltipIcon}
					<span className="min-w-0 break-words font-medium">{title}</span>
				</div>
				{trimmedDescription ? (
					<div className={CHIP_TOOLTIP_DESCRIPTION_CLASS}>
						{trimmedDescription}
					</div>
				) : null}
			</TooltipContent>
		</Tooltip>
	);
}

export function InlineChipText({
	markup,
	onOpenPath,
	labelForPath,
	skillLabel,
	skillDescription,
	commandDescription,
	visuals = [],
	images = [],
	annotationSnapshots = [],
	chipsOnly = false,
}: {
	markup: string;
	onOpenPath?: (path: string) => void;
	labelForPath?: (path: string) => string;
	skillLabel?: (skillId: string) => string;
	skillDescription?: (skillId: string) => string | undefined;
	commandDescription?: (name: string) => string | undefined;
	/** Send-time crops, used to label `{{vis}}` chips. */
	visuals?: readonly ChatVisualAnnotation[];
	/** Send-time attached images, used to preview `{{img}}` chips. */
	images?: readonly PromptImage[];
	/** Reloaded annotation snapshots used when session-local crops are absent. */
	annotationSnapshots?: readonly AnnotationSnapshot[];
	/** Edit box: chips only, the textarea holds the prose. */
	chipsOnly?: boolean;
}) {
	const parts = parseInlineTokenParts(markup);
	const vaultDirPaths = useVaultStore((state) => state.vaultDirPaths);
	const vaultPaperPaths = useVaultStore((state) => state.vaultPaperPaths);
	const directoryPaths = useMemo(
		() => toPathSet(vaultDirPaths),
		[vaultDirPaths],
	);
	const paperPaths = useMemo(
		() => toPathSet(vaultPaperPaths),
		[vaultPaperPaths],
	);
	const ordinals = new Map(
		planAnnotationRefs(markup).map((ref) => [
			ref.kind === "selection"
				? `selection:${ref.selection.id}`
				: `visual:${ref.id}`,
			ref.n,
		]),
	);
	const visualsById = new Map(visuals.map((item) => [item.id, item]));
	const imagesById = new Map(
		images.flatMap((item) => (item.id ? [[item.id, item] as const] : [])),
	);
	const snapshotsByN = new Map(
		annotationSnapshots.map((snapshot) => [snapshot.n, snapshot]),
	);
	const imageOrdinals = new Map<string, number>();
	let nextImageOrdinal = 1;
	const nodes: ReactNode[] = [];
	parts.forEach((part, index) => {
		const key = `${part.type}-${index}`;
		if (part.type === "text") {
			if (chipsOnly || !part.value) return;
			nodes.push(<span key={key}>{part.value}</span>);
			return;
		}
		if (part.type === "mention") {
			const plazaEntry = lookupPlazaMention(part.path);
			const plazaTitle = plazaMentionTitle(part.path);
			const label =
				plazaTitle ||
				basenameOf(part.path) ||
				labelForPath?.(part.path) ||
				part.path;
			const fullTitle =
				plazaEntry?.title.trim() ||
				plazaTitle ||
				labelForPath?.(part.path) ||
				basenameOf(part.path) ||
				part.path;
			const description = plazaEntry
				? plazaEntry.abstract?.trim() ||
					plazaEntry.url?.trim() ||
					plazaEntry.sourceLabel
				: part.path !== fullTitle
					? part.path
					: undefined;
			const open =
				onOpenPath && !isPlazaMentionPath(part.path)
					? () => onOpenPath(part.path)
					: undefined;
			nodes.push(
				<ChipShell
					key={key}
					label={label}
					title={fullTitle}
					description={description}
					ariaLabel={isPlazaMentionPath(part.path) ? fullTitle : part.path}
					prefix={
						<ContextPathIcon
							path={part.path}
							directoryPaths={directoryPaths}
							paperPaths={paperPaths}
							className="size-3 shrink-0"
						/>
					}
					tooltipIcon={
						<ContextPathIcon
							path={part.path}
							directoryPaths={directoryPaths}
							paperPaths={paperPaths}
							className={CHIP_TOOLTIP_ICON_CLASS}
						/>
					}
					onOpen={open}
				/>,
			);
			return;
		}
		if (part.type === "skill") {
			const rawName = skillLabel?.(part.skillId) ?? part.skillId;
			const label = displaySkillName(rawName) || part.skillId;
			nodes.push(
				<ChipShell
					key={key}
					label={label}
					title={label}
					description={skillDescription?.(part.skillId)?.trim() || undefined}
					prefix={<Sparkles className="size-3 shrink-0" aria-hidden />}
					tooltipIcon={
						<Sparkles className={CHIP_TOOLTIP_ICON_CLASS} aria-hidden />
					}
				/>,
			);
			return;
		}
		if (part.type === "command") {
			const label = displaySkillName(part.name);
			if (!label) return;
			const title = commandInvocationLabel(part.name) || part.name;
			nodes.push(
				<ChipShell
					key={key}
					label={label}
					title={title}
					description={commandDescription?.(part.name)?.trim() || undefined}
					prefix={<span className="font-mono">{commandPrefix(part.name)}</span>}
					tooltipIcon={
						<Terminal className={CHIP_TOOLTIP_ICON_CLASS} aria-hidden />
					}
				/>,
			);
			return;
		}
		if (part.type === "selection") {
			nodes.push(
				<SentAnnotationChip
					key={key}
					selection={part.selection}
					snapshot={selectionSnapshot(
						part.selection,
						ordinals.get(`selection:${part.selection.id}`) ?? index + 1,
					)}
				/>,
			);
			return;
		}
		if (part.type === "visual") {
			const n = ordinals.get(`visual:${part.id}`) ?? index + 1;
			const visual = visualsById.get(part.id);
			const storedSnapshot = visual ? undefined : snapshotsByN.get(n);
			nodes.push(
				<SentAnnotationChip
					key={key}
					snapshot={
						storedSnapshot ?? {
							n,
							kind: "visual",
							comment: visual?.comment,
							...(visual?.kind === "browser"
								? {
										browserSource: visual.source,
										quote: visual.source.text,
										source: browserSourceLabel(visual.source),
									}
								: {
										page: visual?.page,
										source: visual?.paperPath,
										visualKind: visual?.visualKind,
										passage: visual?.passage,
									}),
						}
					}
					image={visual?.image}
				/>,
			);
			return;
		}
		if (part.type === "image") {
			let n = imageOrdinals.get(part.id);
			if (n === undefined) {
				n = nextImageOrdinal;
				imageOrdinals.set(part.id, n);
				nextImageOrdinal += 1;
			}
			nodes.push(
				<SentImageChip key={key} image={imagesById.get(part.id)} index={n} />,
			);
		}
	});
	if (nodes.length === 0) return null;
	return (
		<TooltipProvider delayDuration={CHIP_TOOLTIP_DELAY_MS}>
			<span className="whitespace-pre-wrap break-words text-base leading-relaxed">
				{nodes}
			</span>
		</TooltipProvider>
	);
}
