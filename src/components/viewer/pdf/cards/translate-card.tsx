import {
	BookA,
	Check,
	Copy,
	Languages,
	Pin,
	PinOff,
	Settings2Icon,
	X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ThinkingOrb } from "thinking-orbs";
import { MessageResponse } from "@/components/agent/message";
import { Button } from "@/components/ui/button";
import { SelectionCard } from "@/components/viewer/pdf/cards/selection-card";
import { isEditableClipboardTarget } from "@/components/viewer/pdf/host-dom";
import type { CardScreenPoint } from "@/components/viewer/pdf/types";
import { useSettings } from "@/hooks/use-app-stores";
import { useTypewriter } from "@/hooks/use-typewriter";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { isDictionaryLookup } from "@/lib/translate/dictionary";
import type { SelectionTranslateMode } from "@/lib/translate/types";

const TRANSLATE_CARD_WIDTH = 340;
const TRANSLATE_CARD_MIN_WIDTH = 220;
const TRANSLATE_CARD_MAX_WIDTH = 500;
const TRANSLATE_CARD_HEIGHT = 480;

type TranslateCardProps = {
	screen: CardScreenPoint;
	preferRight?: boolean;
	/** Translation text (may stream in) */
	result: string;
	streaming: boolean;
	error: string | null;
	/** Open Translate settings from an API failure state. */
	onOpenSettings: () => void;
	/** Dismiss the card; unpinned results are discarded on dismissal. */
	onHide: () => void;
	/** Whether this result and its source marker survive card dismissal. */
	pinned?: boolean;
	/** Toggle whether the result is kept with a persistent source marker. */
	onTogglePin?: () => void;
	onBoundsChange?: (bounds: DOMRectReadOnly) => void;
	onPointerEnter?: () => void;
	onPointerLeave?: () => void;
	sourceText?: string;
	mode?: SelectionTranslateMode;
	onModeChange?: (mode: SelectionTranslateMode) => void;
};

/**
 * PDF selection translation — shared SelectionCard shell with dismiss / pin.
 * Content-sized up to a generous cap so long paragraphs read in full; only
 * results that overflow the cap (or the viewport) scroll, without a visible
 * scrollbar inside the card.
 */
export function TranslateCard({
	screen,
	preferRight = false,
	result,
	streaming,
	error,
	onOpenSettings,
	onHide,
	pinned = false,
	onTogglePin,
	onBoundsChange,
	onPointerEnter,
	onPointerLeave,
	sourceText,
	mode: requestedMode,
	onModeChange,
}: TranslateCardProps) {
	const { t } = useTranslation("viewer");
	// A completed click elsewhere on the page dismisses the result (default).
	// Settings → Translate can keep the card always visible instead; scrolling
	// and page turns never close it either way (see SelectionCard's outside
	// click).
	const alwaysShowCard = useSettings(
		(s) => s.translate.alwaysShowTranslateCard,
	);
	const mode =
		requestedMode ??
		(isDictionaryLookup(sourceText ?? "") ? "dictionary" : "translate");
	const showResult = result.trim().length > 0;
	const typed = useTypewriter(result, mode === "translate");
	const typing = streaming || typed.typing;
	const showLoading = streaming && !showResult;
	const scrollPortRef = useRef<HTMLDivElement>(null);
	/**
	 * Follow the stream tail only once the reader is at the bottom. Translating
	 * a long passage must not drag the card away from its beginning, and a
	 * scroll up mid-stream must win over the next chunk.
	 */
	const stickToBottomRef = useRef(false);
	/** scrollTop we wrote ourselves; its scroll event is not a reader scroll. */
	const followWriteRef = useRef<number | null>(null);
	const [copied, setCopied] = useState(false);

	// 根据模式切换标题和 loading 文案
	const title =
		mode === "dictionary"
			? t("selection.dictionaryTitle")
			: t("selection.translateTitle");
	const loadingText =
		mode === "dictionary"
			? t("selection.lookingUp")
			: t("selection.translating");

	/** Smallest height that still shows the header. */
	const [resizeMinHeight, setResizeMinHeight] = useState<number>();

	const copyResult = useCallback(async () => {
		const ok = await copyTextToClipboard(result.trim(), {
			errorMessage: t("selection.translateCopyFailed"),
		});
		if (ok) setCopied(true);
	}, [result, t]);

	useEffect(() => {
		// This nonmodal card stays open when focus leaves it. Scope the keys to
		// its mounted lifetime. Escape also works while the writing source
		// retains focus after its toolbar opens the card.
		const onKeyDown = (event: KeyboardEvent) => {
			// A new selection menu owns C while the previous result stays open.
			if (
				event.key.toLowerCase() === "c" &&
				document.querySelector(
					'[data-selection-menu] button[aria-keyshortcuts="C"]',
				)
			)
				return;
			const action =
				event.key === "Escape"
					? onHide
					: event.key.toLowerCase() === "p"
						? onTogglePin
						: event.key.toLowerCase() === "c" && showResult
							? copyResult
							: undefined;
			const escapeFromWritingSource =
				event.key === "Escape" &&
				event.target instanceof Element &&
				event.target.closest("[data-writing-source] .cm-content");
			if (
				!action ||
				event.defaultPrevented ||
				event.isComposing ||
				event.repeat ||
				event.altKey ||
				event.ctrlKey ||
				event.metaKey ||
				event.shiftKey ||
				(!escapeFromWritingSource && isEditableClipboardTarget(event.target))
			)
				return;
			const overlay =
				event.target instanceof Element
					? event.target.closest(
							"[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox']",
						)
					: null;
			if (overlay && !overlay.contains(scrollPortRef.current)) return;
			event.preventDefault();
			void action();
		};
		// Capture before the card's action tooltip can consume Escape.
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [copyResult, onHide, onTogglePin, showResult]);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: changing modes resets the copy feedback and stream scroll position.
	useEffect(() => {
		setCopied(false);
		stickToBottomRef.current = false;
		followWriteRef.current = null;
	}, [mode]);

	const handleScroll = () => {
		const el = scrollPortRef.current;
		if (!el) return;
		const written = followWriteRef.current;
		followWriteRef.current = null;
		// Our own follow write lands at the bottom; a reader scroll up sits above it.
		if (written != null && el.scrollTop >= written - 1) return;
		stickToBottomRef.current =
			el.scrollHeight - el.scrollTop - el.clientHeight < 24;
	};

	// A new run starts at the beginning: the reader may still be reading the
	// top while later chunks arrive.
	useEffect(() => {
		if (!streaming) return;
		stickToBottomRef.current = false;
		followWriteRef.current = null;
	}, [streaming]);

	// Follow the stream tail only when the reader already sits at the bottom;
	// the card never scrolls itself away from earlier text.
	// biome-ignore lint/correctness/useExhaustiveDependencies: result is the re-run trigger for new chunks, not a value read inside
	useEffect(() => {
		const el = scrollPortRef.current;
		if (!el || !typing || !stickToBottomRef.current) return;
		followWriteRef.current = el.scrollHeight;
		el.scrollTop = el.scrollHeight;
	}, [result, typed.text, typing]);

	// Keep the header visible when the card is shrunk: the floor is
	// everything outside the translation scrollport (header + margins).
	useEffect(() => {
		const port = scrollPortRef.current;
		const card = port?.closest<HTMLElement>('[role="dialog"]');
		if (!port || !card) return;
		const measure = () => {
			setResizeMinHeight(Math.ceil(card.offsetHeight - port.clientHeight));
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(card);
		observer.observe(port);
		return () => observer.disconnect();
	}, []);

	return (
		<SelectionCard
			screen={screen}
			width={TRANSLATE_CARD_WIDTH}
			height={TRANSLATE_CARD_HEIGHT}
			// Content-sized: hug the anchor and shrink near viewport edges instead
			// of pre-shifting by the full preferred height.
			trackPin
			draggable
			resizable
			// Reopen at the width the user dragged this card to last time.
			rememberWidth="translate"
			resizeMinWidth={TRANSLATE_CARD_MIN_WIDTH}
			resizeMaxWidth={TRANSLATE_CARD_MAX_WIDTH}
			// Never shrink past the header (0 until measured).
			resizeMinHeight={resizeMinHeight ?? 0}
			preferRight={preferRight}
			preferBelow
			// Opaque card: the default translucent shell picks up the white paper
			// behind it and reads as a washed-out gray in the dark theme.
			className="bg-background!"
			// Slightly tighter header than other selection cards.
			headerClassName="pt-2 pb-1.5"
			title={title}
			ariaLive="polite"
			onBoundsChange={onBoundsChange}
			onPointerEnter={onPointerEnter}
			onPointerLeave={onPointerLeave}
			onOutsideClick={alwaysShowCard ? undefined : onHide}
			actions={[
				...(onModeChange && isDictionaryLookup(sourceText ?? "")
					? [
							{
								id: "mode",
								label: t(
									mode === "dictionary"
										? "selection.switchToTranslation"
										: "selection.switchToDictionary",
								),
								onClick: () =>
									onModeChange(
										mode === "dictionary" ? "translate" : "dictionary",
									),
								icon:
									mode === "dictionary" ? (
										<Languages className="size-3.5" />
									) : (
										<BookA className="size-3.5" />
									),
							},
						]
					: []),
				...(showResult
					? [
							{
								id: "copy",
								label: t(copied ? "selection.copied" : "selection.copy"),
								onClick: () => void copyResult(),
								icon: copied ? <Check /> : <Copy />,
								shortcut: "C",
							},
						]
					: []),
				...(onTogglePin
					? [
							{
								id: "pin",
								label: t(
									pinned
										? "selection.translateUnpin"
										: "selection.translatePin",
								),
								onClick: onTogglePin,
								icon: pinned ? (
									<PinOff className="size-3.5" />
								) : (
									<Pin className="size-3.5" />
								),
								pressed: pinned,
								shortcut: "P",
							},
						]
					: []),
				{
					label: t("selection.translateHide"),
					onClick: onHide,
					icon: <X className="size-3.5" />,
					shortcut: "Escape",
				},
			]}
			// Body only constrains flex; the content owns its own scrollport so the
			// card body never scrolls and never draws a bar under the resize grip.
			bodyClassName="min-h-0 overflow-hidden p-0 [scrollbar-width:none]! [&::-webkit-scrollbar]:hidden!"
		>
			<div
				ref={scrollPortRef}
				onScroll={handleScroll}
				className="agentero-scroll mx-3 mt-2 mb-2.5 flex min-h-0 flex-1 flex-col gap-1.5 overflow-x-hidden overflow-y-auto py-0.5 pr-0.5 [scrollbar-width:none]! [&::-webkit-scrollbar]:hidden!"
			>
				{mode === "dictionary" && (
					<p className="break-words font-semibold text-base leading-snug">
						{sourceText}
					</p>
				)}
				{showLoading ? <StreamingOrb label={loadingText} /> : null}

				{showResult ? (
					<MessageResponse
						isAnimating={typing}
						className={`min-w-0 break-words text-[0.9375rem] text-foreground leading-relaxed ${mode === "dictionary" ? "space-y-2 whitespace-normal [&_p]:my-0" : "whitespace-pre-wrap"}`}
					>
						{mode === "dictionary" ? result : typed.text}
					</MessageResponse>
				) : null}

				{/* 流式未完成或打字机未追上时，动画跟在最新文字后面 */}
				{typing && showResult && !error ? (
					<StreamingOrb label={loadingText} showLabel={false} />
				) : null}

				{!showLoading && !showResult && !error ? (
					<p className="text-muted-foreground text-sm">{loadingText}</p>
				) : null}

				{error ? (
					<div className="flex flex-col items-start gap-1.5">
						<p className="text-destructive text-sm" role="alert">
							{error}
						</p>
						<Button
							type="button"
							size="xs"
							variant="outline"
							className="gap-1 px-1.5"
							onClick={onOpenSettings}
						>
							<Settings2Icon className="size-3" />
							{t("selection.translateOpenSettings")}
						</Button>
					</div>
				) : null}
			</div>
		</SelectionCard>
	);
}

/** Same orb as the Agent chat; label optional when it trails streamed text. */
function StreamingOrb({
	label,
	showLabel = true,
}: {
	label: string;
	showLabel?: boolean;
}) {
	return (
		<div className="inline-flex items-center gap-2 text-muted-foreground text-sm">
			<ThinkingOrb state="working" size={20} theme="auto" aria-label={label} />
			{showLabel ? <span>{label}</span> : null}
		</div>
	);
}
