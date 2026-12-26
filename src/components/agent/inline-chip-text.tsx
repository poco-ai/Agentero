/**
 * Sent-message view of composer chips and annotation snapshots.
 * The ACP body is plain text; this redraws the chips from the stored draft.
 */
import { Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { useMemo } from "react";
import { ContextPathIcon } from "@/components/agent/context-path-icon";
import { SENT_MESSAGE_CHIP_CLASS } from "@/components/agent/reference-chip-style";
import {
	SentAnnotationChip,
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
import { browserSourceLabel } from "@/lib/agent/browser-reference";
import type { ChatVisualAnnotation } from "@/lib/agent/chat-state";
import {
	commandInvocationLabel,
	commandPrefix,
	displaySkillName,
	mentionChipLabel,
	parseInlineTokenParts,
} from "@/lib/agent/composer-inline-tokens";
import { toPathSet } from "@/lib/agent/context-path-icon";
import { isPlazaMentionPath } from "@/lib/agent/plaza-mention";
import { cn } from "@/lib/core/utils";

function ChipShell({
	label,
	title,
	prefix,
	onOpen,
}: {
	label: string;
	title: string;
	prefix: ReactNode;
	onOpen?: () => void;
}) {
	const chip = onOpen ? (
		<button
			type="button"
			data-composer-chip="true"
			className={cn(
				SENT_MESSAGE_CHIP_CLASS,
				"cursor-pointer hover:bg-primary/10",
			)}
			aria-label={title || label}
			onClick={onOpen}
		>
			{prefix}
			<span className="min-w-0 truncate">{label}</span>
		</button>
	) : (
		<span data-composer-chip="true" className={SENT_MESSAGE_CHIP_CLASS}>
			{prefix}
			<span className="min-w-0 truncate">{label}</span>
		</span>
	);
	if (!title) return chip;
	return (
		<Tooltip>
			<TooltipTrigger asChild>{chip}</TooltipTrigger>
			<TooltipContent side="top">{title}</TooltipContent>
		</Tooltip>
	);
}

export function InlineChipText({
	markup,
	onOpenPath,
	visuals = [],
	annotationSnapshots = [],
	chipsOnly = false,
}: {
	markup: string;
	onOpenPath?: (path: string) => void;
	/** Send-time crops, used to label `{{vis}}` chips. */
	visuals?: readonly ChatVisualAnnotation[];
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
	const snapshotsByN = new Map(
		annotationSnapshots.map((snapshot) => [snapshot.n, snapshot]),
	);
	const nodes: ReactNode[] = [];
	parts.forEach((part, index) => {
		const key = `${part.type}-${index}`;
		if (part.type === "text") {
			if (chipsOnly || !part.value) return;
			nodes.push(<span key={key}>{part.value}</span>);
			return;
		}
		if (part.type === "mention") {
			const label = mentionChipLabel(part.path);
			const open =
				onOpenPath && !isPlazaMentionPath(part.path)
					? () => onOpenPath(part.path)
					: undefined;
			nodes.push(
				<ChipShell
					key={key}
					label={label}
					title={isPlazaMentionPath(part.path) ? label : part.path}
					prefix={
						<ContextPathIcon
							path={part.path}
							directoryPaths={directoryPaths}
							paperPaths={paperPaths}
							className="size-3 shrink-0"
						/>
					}
					onOpen={open}
				/>,
			);
			return;
		}
		if (part.type === "skill") {
			const label = displaySkillName(part.skillId);
			nodes.push(
				<ChipShell
					key={key}
					label={label}
					title={part.skillId}
					prefix={<Sparkles className="size-3 shrink-0" />}
				/>,
			);
			return;
		}
		if (part.type === "command") {
			const label = displaySkillName(part.name);
			if (!label) return;
			nodes.push(
				<ChipShell
					key={key}
					label={label}
					title={commandInvocationLabel(part.name)}
					prefix={<span className="font-mono">{commandPrefix(part.name)}</span>}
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
		}
	});
	if (nodes.length === 0) return null;
	return (
		<TooltipProvider delayDuration={300}>
			<span className="whitespace-pre-wrap break-words text-base leading-relaxed">
				{nodes}
			</span>
		</TooltipProvider>
	);
}
