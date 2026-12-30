/** Read-only annotation references captured on a sent message. */
import { ImageIcon, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { defaultRemarkPlugins } from "streamdown";
import { AnnotationSnapshotCards } from "@/components/agent/annotation-snapshot-cards";
import { MessageResponse } from "@/components/agent/message";
import {
	formulaReferenceLabel,
	quoteChipLabel,
} from "@/components/agent/quote-chip-label";
import {
	FORMULA_CROP_CLASS,
	REFERENCE_LABEL_CLASS,
	REFERENCE_ROW_CLASS,
	SENT_REFERENCE_CHIP_CLASS,
} from "@/components/agent/reference-chip-style";
import { AgentCitationLink } from "@/components/agent/rendering/agent-citation-link";
import { QuoteIcon } from "@/components/icons/quote-icon";
import { SelectionSourceButton } from "@/components/selection/selection-source-button";
import {
	HoverCard,
	HoverCardContent,
	HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
	type AnnotationSnapshot,
	snapshotQuotesSourceText,
} from "@/lib/agent/annotation-snapshot";
import type { PromptImage } from "@/lib/agent/api";
import type { ChatVisualAnnotation } from "@/lib/agent/chat-state";
import { quotesSourceText } from "@/lib/agent/selection-source-kind";
import type { SelectionContext } from "@/lib/agent/selection-store";
import { cn } from "@/lib/core/utils";
import { remarkHighlightToHtml } from "@/lib/markdown/highlight-to-html";

export function SentAnnotationChip({
	snapshot,
	selection,
	image,
}: {
	snapshot: AnnotationSnapshot;
	selection?: SelectionContext;
	image?: ChatVisualAnnotation["image"];
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const visual = snapshot.kind === "visual";
	const formulaCrop = visual && snapshot.visualKind === "formula";
	const comment = snapshot.comment?.replace(/\s+/g, " ").trim();
	const fallback = snapshot.page
		? t("composer.visualAnnotationPage", { page: snapshot.page })
		: t("transcript.annotationLabel", { n: snapshot.n });
	const label =
		selection?.surface === "openreview" && selection.sourceTitle
			? selection.sourceTitle
			: snapshot.browserSource
				? snapshot.browserSource.title ||
					snapshot.browserSource.url ||
					t("composer.browserAnnotation")
				: formulaCrop
					? comment ||
						(snapshot.page
							? formulaReferenceLabel(t, snapshot.page, snapshot.passage)
							: fallback)
					: quoteChipLabel(
							snapshot.quote ?? "",
							snapshotQuotesSourceText(snapshot),
						) ||
						comment ||
						fallback;
	const buildLog = selection?.surface === "build-log";
	const Icon = buildLog
		? TriangleAlert
		: visual && !formulaCrop
			? ImageIcon
			: QuoteIcon;
	return (
		<HoverCard
			open={open}
			onOpenChange={setOpen}
			openDelay={150}
			closeDelay={180}
		>
			<HoverCardTrigger asChild>
				<button
					type="button"
					data-composer-chip={visual ? "visual" : "selection"}
					data-annotation-snapshot={snapshot.n}
					aria-label={
						snapshot.browserSource
							? `${t("composer.browserAnnotation")} · ${label} · ${snapshot.browserSource.url}`
							: label
					}
					className={SENT_REFERENCE_CHIP_CLASS}
					onFocus={() => setOpen(true)}
					onBlur={() => setOpen(false)}
					onClick={() => setOpen(true)}
				>
					<span className={REFERENCE_ROW_CLASS}>
						<Icon
							className={cn("size-3 shrink-0", buildLog && "text-destructive")}
							aria-hidden
						/>
						<span className={REFERENCE_LABEL_CLASS}>{label}</span>
					</span>
				</button>
			</HoverCardTrigger>
			<HoverCardContent
				data-annotation-ui
				align="end"
				collisionPadding={8}
				className="max-h-[min(24rem,var(--radix-hover-card-content-available-height))] w-[min(28rem,calc(100vw-1rem))] overflow-y-auto"
			>
				{selection ? <SelectionSourceButton selection={selection} /> : null}
				{image?.data && snapshot.passage?.before ? (
					<p className="mb-2 break-words">{snapshot.passage.before}</p>
				) : null}
				{image?.data ? (
					<img
						src={`data:${image.mimeType || "image/png"};base64,${image.data}`}
						alt={
							snapshot.browserSource
								? t("composer.browserAnnotationPreviewAlt")
								: t("composer.visualAnnotationPreviewAlt", {
										page: snapshot.page,
									})
						}
						className={cn(
							"mb-2 max-h-48 w-full rounded-md object-contain",
							formulaCrop && FORMULA_CROP_CLASS,
						)}
					/>
				) : null}
				{image?.data && snapshot.passage?.after ? (
					<p className="mb-2 break-words">{snapshot.passage.after}</p>
				) : null}
				<AnnotationSnapshotCards
					// The passage is above, with the crop in place of its raw text.
					snapshots={[
						image?.data ? { ...snapshot, passage: undefined } : snapshot,
					]}
				/>
			</HoverCardContent>
		</HoverCard>
	);
}

/** Read-only attached-image chip captured inline on a sent or queued message. */
export function SentImageChip({
	image,
	index,
}: {
	image?: PromptImage;
	index: number;
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const label =
		image?.filename?.trim() ||
		t("composer.attachedImageDetailTitle", { index });
	const src = image?.data
		? `data:${image.mimeType || "image/png"};base64,${image.data}`
		: null;
	const chip = (
		<button
			type="button"
			data-composer-chip="image"
			aria-label={label}
			className={SENT_REFERENCE_CHIP_CLASS}
			onFocus={() => setOpen(true)}
			onBlur={() => setOpen(false)}
			onClick={() => setOpen(true)}
		>
			<span className={REFERENCE_ROW_CLASS}>
				<ImageIcon className="size-3 shrink-0" aria-hidden />
				<span className={REFERENCE_LABEL_CLASS}>{label}</span>
			</span>
		</button>
	);
	if (!src) {
		return (
			<span data-composer-chip="image" className={SENT_REFERENCE_CHIP_CLASS}>
				<span className={REFERENCE_ROW_CLASS}>
					<ImageIcon className="size-3 shrink-0" aria-hidden />
					<span className={REFERENCE_LABEL_CLASS}>{label}</span>
				</span>
			</span>
		);
	}
	return (
		<HoverCard
			open={open}
			onOpenChange={setOpen}
			openDelay={150}
			closeDelay={180}
		>
			<HoverCardTrigger asChild>{chip}</HoverCardTrigger>
			<HoverCardContent
				data-annotation-ui
				align="end"
				collisionPadding={8}
				className="max-h-[min(24rem,var(--radix-hover-card-content-available-height))] w-[min(24rem,calc(100vw-1rem))] overflow-y-auto p-3"
			>
				<p
					className="mb-2 truncate text-xs text-muted-foreground"
					title={label}
				>
					{label}
				</p>
				<img
					src={src}
					alt={t("composer.attachedImagePreviewAlt", { index })}
					className="max-h-56 w-full rounded-md border border-border/70 bg-muted/30 object-contain"
				/>
			</HoverCardContent>
		</HoverCard>
	);
}

export function selectionSnapshot(
	selection: SelectionContext,
	n: number,
): AnnotationSnapshot {
	return {
		n,
		kind: "text",
		quote: selection.quoteMarkdown ?? selection.text,
		...(quotesSourceText(selection.surface, selection.sourcePath)
			? { sourceText: true }
			: {}),
		comment: selection.comment,
		source: selection.sourceTitle || selection.sourcePath,
		page: selection.page,
		translation: selection.context?.translation,
	};
}

/** Render numbered markers as references while preserving Markdown around them. */
export function AnnotationMarkerText({
	text,
	snapshots,
}: {
	text: string;
	snapshots: readonly AnnotationSnapshot[];
}) {
	const byN = new Map(snapshots.map((snapshot) => [snapshot.n, snapshot]));
	return (
		<MessageResponse
			className="text-base leading-relaxed"
			remarkPlugins={[
				...Object.values(defaultRemarkPlugins),
				remarkHighlightToHtml,
				annotationReferences,
			]}
			components={{
				a: (props) => {
					const { href } = props;
					const n = Number(href?.match(/^#agentero-annotation-(\d+)$/)?.[1]);
					const snapshot = byN.get(n);
					return snapshot ? (
						<SentAnnotationChip snapshot={snapshot} />
					) : Number.isFinite(n) ? (
						<span>{props.children}</span>
					) : (
						<AgentCitationLink {...props} />
					);
				},
			}}
		>
			{text}
		</MessageResponse>
	);
}

type MarkdownNode = {
	type: string;
	value?: string;
	url?: string;
	children?: MarkdownNode[];
};

export function LooseSelectionChips({
	selections,
}: {
	selections: readonly SelectionContext[];
}) {
	return (
		<>
			{selections.map((selection, index) => (
				<SentAnnotationChip
					key={selection.id}
					selection={selection}
					snapshot={selectionSnapshot(selection, index + 1)}
				/>
			))}
		</>
	);
}

// Transform only Markdown text nodes, keeping code and link destinations intact.
function annotationReferences() {
	return (tree: MarkdownNode) => {
		const walk = (node: MarkdownNode) => {
			if (
				!node.children ||
				node.type === "link" ||
				node.type === "linkReference"
			)
				return;
			node.children = node.children.flatMap((child) => {
				if (child.type !== "text" || !child.value) {
					walk(child);
					return [child];
				}
				const parts: MarkdownNode[] = [];
				let last = 0;
				for (const match of child.value.matchAll(/\[Annotation (\d+)\]/g)) {
					const n = Number(match[1]);
					const index = match.index ?? 0;
					if (index > last)
						parts.push({ type: "text", value: child.value.slice(last, index) });
					parts.push({
						type: "link",
						url: `#agentero-annotation-${n}`,
						children: [{ type: "text", value: match[0] }],
					});
					last = index + match[0].length;
				}
				if (last === 0) return [child];
				if (last < child.value.length)
					parts.push({ type: "text", value: child.value.slice(last) });
				return parts;
			});
		};
		walk(tree);
	};
}
