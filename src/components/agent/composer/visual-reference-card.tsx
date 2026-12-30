import { Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
	placeAnchoredPopover,
	remToPx,
} from "@/components/agent/composer/anchored-popover";
import {
	clientRectMoved,
	paperSourceLabel,
	QuotationHoverCard,
} from "@/components/agent/composer/composer-annotations";
import { FORMULA_CROP_CLASS } from "@/components/agent/reference-chip-style";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { browserSourceLabel } from "@/lib/agent/browser-reference";
import {
	isPdfVisualDraft,
	type PdfVisualDraft,
	type VisualDraft,
} from "@/lib/agent/visual-context-store";
import { cn } from "@/lib/core/utils";
import type { ComposerInlineImage } from "./composer-inline-dom";

/** Matches `normalizeComment` in the visual draft store. */
const MAX_VISUAL_COMMENT_CHARS = 2000;

/** Hover card for one visual reference. A formula crop reads as a quotation. */
export function VisualReferenceCard({
	labelForPath,
	paperPaths,
	...props
}: AnnotatedVisualCardProps & {
	/** Same paper label as the file tree. */
	labelForPath: (path: string) => string;
	/** Vault-relative paper folders, used to split `papers/<dir>/<paper>`. */
	paperPaths: ReadonlySet<string>;
}) {
	const { draft, anchor, onHoverHold, onHoverRelease } = props;
	if (isPdfVisualDraft(draft) && draft.visualKind === "formula") {
		return (
			<FormulaReferenceCard
				draft={draft}
				anchor={anchor}
				labelForPath={labelForPath}
				paperPaths={paperPaths}
				onHoverHold={onHoverHold}
				onHoverRelease={onHoverRelease}
			/>
		);
	}
	return <AnnotatedVisualCard {...props} />;
}

/**
 * Quotation card for a formula crop: the selected prose with the crop in place
 * of the formula. Deletion stays on the composer with Backspace / Delete.
 */
function FormulaReferenceCard({
	draft,
	anchor,
	labelForPath,
	paperPaths,
	onHoverHold,
	onHoverRelease,
}: {
	draft: PdfVisualDraft;
	anchor: HTMLElement;
	labelForPath: (path: string) => string;
	paperPaths: ReadonlySet<string>;
	onHoverHold: () => void;
	onHoverRelease: () => void;
}) {
	const { t } = useTranslation("agent");
	const [zoomOpen, setZoomOpen] = useState(false);
	const { page, paperPath, passage } = draft;
	const comment = draft.comment.trim();
	const src = visualDraftSrc(draft);
	return (
		<QuotationHoverCard
			anchor={anchor}
			source={
				paperSourceLabel(paperPath, labelForPath, paperPaths, t) ?? paperPath
			}
			page={page}
			keepOpen={zoomOpen}
			onHoverHold={onHoverHold}
			onHoverRelease={onHoverRelease}
		>
			<div className="mt-2.5 space-y-2 break-words text-[13px] text-foreground leading-[1.6]">
				{passage?.before ? (
					<p data-annotation-selectable className="select-text">
						{passage.before}
					</p>
				) : null}
				{src ? (
					<ZoomableCrop
						src={src}
						alt=""
						previewAlt={t("composer.visualAnnotationPreviewAlt", { page })}
						imageClassName={FORMULA_CROP_CLASS}
						open={zoomOpen}
						onOpenChange={(open) => {
							setZoomOpen(open);
							if (!open) onHoverRelease();
						}}
					/>
				) : null}
				{passage?.after ? (
					<p data-annotation-selectable className="select-text">
						{passage.after}
					</p>
				) : null}
				{comment ? (
					<p
						data-annotation-selectable
						className="whitespace-pre-wrap text-muted-foreground text-xs leading-relaxed select-text"
					>
						{comment}
					</p>
				) : null}
			</div>
		</QuotationHoverCard>
	);
}

type AnnotatedVisualCardProps = {
	draft: VisualDraft;
	index: number;
	anchor: HTMLElement;
	onHoverHold: () => void;
	onHoverRelease: () => void;
	onRemove: (id: string) => void;
	onUpdateComment: (id: string, comment: string) => void;
};

/**
 * Card for a crop the user annotates. The note is edited here and delete is
 * explicit — hovering or clicking the reference itself must not drop the draft.
 */
function AnnotatedVisualCard({
	draft,
	index,
	anchor,
	onHoverHold,
	onHoverRelease,
	onRemove,
	onUpdateComment,
}: AnnotatedVisualCardProps) {
	const { t } = useTranslation(["agent", "common"]);
	const [zoomOpen, setZoomOpenState] = useState(false);
	const zoomOpenRef = useRef(false);
	const setZoomOpen = (next: boolean) => {
		const wasOpen = zoomOpenRef.current;
		zoomOpenRef.current = next;
		setZoomOpenState(next);
		if (!next && wasOpen) onHoverRelease();
	};
	const [rect, setRect] = useState(() => anchor.getBoundingClientRect());
	useLayoutEffect(() => {
		const update = () => {
			if (!anchor.isConnected) {
				onHoverRelease();
				return;
			}
			// A new DOMRect is always a new state value; guard so scrolling any
			// container (capture listener) skips no-op re-renders of this card.
			const next = anchor.getBoundingClientRect();
			setRect((prev) => (clientRectMoved(prev, next) ? next : prev));
		};
		update();
		window.addEventListener("scroll", update, true);
		window.addEventListener("resize", update);
		return () => {
			window.removeEventListener("scroll", update, true);
			window.removeEventListener("resize", update);
		};
	}, [anchor, onHoverRelease]);
	useLayoutEffect(() => {
		if (!anchor.isConnected) onHoverRelease();
	});
	const placeBelow = rect.top < 320;
	if (typeof document === "undefined") return null;
	const position = placeAnchoredPopover(rect, {
		width: remToPx(22),
		viewportWidth: window.innerWidth,
		placeBelow,
	});
	const pageLabel =
		draft.kind === "browser"
			? t("composer.browserAnnotation")
			: t("composer.visualAnnotationPage", { page: draft.page });
	const where =
		draft.kind === "browser"
			? browserSourceLabel(draft.source)
			: draft.paperPath
				? `${pageLabel} · ${draft.paperPath}`
				: pageLabel;
	return createPortal(
		// Hover bridge into the card. The note field and delete button own the actions.
		// biome-ignore lint/a11y/noStaticElementInteractions: pointer bridge so the card stays open between the reference and its actions
		<div
			data-annotation-ui
			className="fixed z-50 max-h-[min(24rem,calc(100vh-2rem))] overflow-y-auto rounded-lg bg-popover p-1.5 text-sm text-popover-foreground shadow-overlay ring-1 ring-foreground/10 motion-safe:animate-in motion-safe:fade-in-0 duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:animate-none"
			style={{
				left: position.left,
				top: position.top,
				width: position.width,
				transform: position.transform,
			}}
			onMouseEnter={onHoverHold}
			onMouseLeave={() => {
				if (zoomOpenRef.current) return;
				onHoverRelease();
			}}
			onMouseDown={(event) => {
				const target = event.target as HTMLElement | null;
				if (target?.closest("textarea, button, input, a")) return;
				event.preventDefault();
			}}
		>
			<VisualReferenceCardBody
				key={draft.id}
				draft={draft}
				index={index}
				where={where}
				commentLabel={t("composer.visualAnnotationCommentLabel")}
				previewAlt={
					draft.kind === "browser"
						? t("composer.browserAnnotationPreviewAlt")
						: t("composer.visualAnnotationPreviewAlt", { page: draft.page })
				}
				zoomOpen={zoomOpen}
				onZoomOpenChange={setZoomOpen}
				removeLabel={t("common:remove")}
				onUpdateComment={(comment) => onUpdateComment(draft.id, comment)}
				onRemove={() => {
					onRemove(draft.id);
					onHoverRelease();
				}}
			/>
		</div>,
		document.body,
	);
}

function VisualReferenceCardBody({
	draft,
	index,
	where,
	commentLabel,
	previewAlt,
	zoomOpen,
	onZoomOpenChange,
	removeLabel,
	onRemove,
	onUpdateComment,
}: {
	draft: VisualDraft;
	index: number;
	where: string;
	commentLabel: string;
	previewAlt: string;
	zoomOpen: boolean;
	onZoomOpenChange: (open: boolean) => void;
	removeLabel: string;
	onRemove: () => void;
	onUpdateComment: (comment: string) => void;
}) {
	const [comment, setComment] = useState(draft.comment);
	const thumb = visualDraftSrc(draft);
	return (
		<div className="flex items-start gap-2 p-3">
			<span className="text-muted-foreground">{index}.</span>
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-2">
					<p
						className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
						title={where}
					>
						{where}
					</p>
					<Button
						type="button"
						size="icon-sm"
						variant="ghost"
						className="shrink-0"
						aria-label={removeLabel}
						onClick={onRemove}
					>
						<Trash2 className="size-4" />
					</Button>
				</div>
				{thumb ? (
					<ZoomableCrop
						src={thumb}
						alt={draft.kind === "browser" ? previewAlt : ""}
						previewAlt={previewAlt}
						className="mt-2"
						open={zoomOpen}
						onOpenChange={onZoomOpenChange}
					/>
				) : null}
				<label
					className="mt-3 mb-1 block text-xs text-muted-foreground"
					htmlFor={`visual-draft-comment-${draft.id}`}
				>
					{commentLabel}
				</label>
				<Textarea
					id={`visual-draft-comment-${draft.id}`}
					value={comment}
					rows={3}
					onChange={(event) => {
						const next = event.target.value.slice(0, MAX_VISUAL_COMMENT_CHARS);
						setComment(next);
						onUpdateComment(next);
					}}
				/>
			</div>
		</div>
	);
}

function visualDraftSrc({ image }: VisualDraft): string | null {
	return image.data
		? `data:${image.mimeType || "image/png"};base64,${image.data}`
		: null;
}

/** Hover preview card for one inline attached image in the composer. */
export function ImageReferenceCard({
	image,
	anchor,
	onHoverHold,
	onHoverRelease,
	onRemove,
}: {
	image: ComposerInlineImage;
	anchor: HTMLElement;
	onHoverHold: () => void;
	onHoverRelease: () => void;
	onRemove: (id: string) => void;
}) {
	const { t } = useTranslation(["agent", "common"]);
	const [zoomOpen, setZoomOpenState] = useState(false);
	const zoomOpenRef = useRef(false);
	const setZoomOpen = (next: boolean) => {
		const wasOpen = zoomOpenRef.current;
		zoomOpenRef.current = next;
		setZoomOpenState(next);
		if (!next && wasOpen) onHoverRelease();
	};
	const [rect, setRect] = useState(() => anchor.getBoundingClientRect());
	useLayoutEffect(() => {
		const update = () => {
			if (!anchor.isConnected) {
				onHoverRelease();
				return;
			}
			const next = anchor.getBoundingClientRect();
			setRect((prev) => (clientRectMoved(prev, next) ? next : prev));
		};
		update();
		window.addEventListener("scroll", update, true);
		window.addEventListener("resize", update);
		return () => {
			window.removeEventListener("scroll", update, true);
			window.removeEventListener("resize", update);
		};
	}, [anchor, onHoverRelease]);
	useLayoutEffect(() => {
		if (!anchor.isConnected) onHoverRelease();
	});
	const placeBelow = rect.top < 320;
	if (typeof document === "undefined") return null;
	const position = placeAnchoredPopover(rect, {
		width: remToPx(20),
		viewportWidth: window.innerWidth,
		placeBelow,
	});
	const label = image.filename?.trim() || t("composer.attachedImage");
	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: pointer bridge so the preview stays open between the chip and its actions
		<div
			data-annotation-ui
			className="fixed z-50 max-h-[min(24rem,calc(100vh-2rem))] overflow-y-auto rounded-lg bg-popover p-2.5 text-sm text-popover-foreground shadow-overlay ring-1 ring-foreground/10 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:animate-none"
			style={{
				left: position.left,
				top: position.top,
				width: position.width,
				transform: position.transform,
			}}
			onMouseEnter={onHoverHold}
			onMouseLeave={() => {
				if (zoomOpenRef.current) return;
				onHoverRelease();
			}}
			onMouseDown={(event) => {
				const target = event.target as HTMLElement | null;
				if (target?.closest("button, input, a")) return;
				event.preventDefault();
			}}
		>
			<div className="flex items-center gap-2">
				<p
					className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
					title={label}
				>
					{label}
				</p>
				<Button
					type="button"
					size="icon-sm"
					variant="ghost"
					className="shrink-0"
					aria-label={t("composer.removeAttachedImage")}
					onClick={() => {
						onRemove(image.id);
						onHoverRelease();
					}}
				>
					<Trash2 className="size-4" />
				</Button>
			</div>
			{image.url ? (
				<ZoomableCrop
					src={image.url}
					alt={label}
					previewAlt={label}
					className="mt-2"
					open={zoomOpen}
					onOpenChange={setZoomOpen}
				/>
			) : null}
		</div>,
		document.body,
	);
}

/** Crop thumbnail that opens the full image in a dialog. */
function ZoomableCrop({
	src,
	alt,
	previewAlt,
	className,
	imageClassName,
	open,
	onOpenChange,
}: {
	src: string;
	alt: string;
	previewAlt: string;
	className?: string;
	imageClassName?: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation("agent");
	const zoomLabel = t("composer.attachedImageOpen");
	return (
		<>
			<button
				type="button"
				className={cn(
					"block w-full cursor-zoom-in rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
					className,
				)}
				title={zoomLabel}
				aria-label={zoomLabel}
				onClick={() => onOpenChange(true)}
			>
				<img
					src={src}
					alt={alt}
					draggable={false}
					className={cn(
						"max-h-40 w-full rounded-md border border-border/70 bg-muted/30 object-contain",
						imageClassName,
					)}
				/>
			</button>
			<Dialog open={open} onOpenChange={onOpenChange}>
				<DialogContent
					className="sm:max-w-[min(92vw,56rem)]"
					aria-describedby={undefined}
				>
					<DialogHeader>
						<DialogTitle>{previewAlt}</DialogTitle>
					</DialogHeader>
					<img
						src={src}
						alt={previewAlt}
						draggable={false}
						className={cn(
							"max-h-[min(80vh,48rem)] w-full object-contain",
							imageClassName,
						)}
					/>
				</DialogContent>
			</Dialog>
		</>
	);
}
