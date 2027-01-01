"use client";

import {
	type ClipboardEvent,
	type FormEvent,
	forwardRef,
	type HTMLAttributes,
	type KeyboardEvent,
	type MouseEvent,
	useCallback,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { useOptionalPromptInputAttachments } from "@/components/agent/composer/prompt-input";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import { useImeGuard } from "@/hooks/use-ime-guard";
import {
	parseInlineTokenParts,
	stripInlineTokens,
} from "@/lib/agent/composer-inline-tokens";
import { decideComposerExternalValueSync } from "@/lib/agent/composer-sync";
import type { VisualDraft } from "@/lib/agent/visual-context-store";
import { cn } from "@/lib/core/utils";
import { isImeKeyboardEvent } from "@/lib/platform/ime";
import { filesFromDataTransfer } from "@/lib/vault/file-accept";
import { AGENT_COMPOSER_INPUT_ATTR } from "@/lib/workspace/agent/composer-focus";

import {
	CARET_PAD,
	CHIP_ATTR,
	type ComposerInlineImage,
	chipToken,
	deleteChipElement,
	findChipAfter,
	findChipBefore,
	hideChipTooltip,
	isCaretAtEnd,
	paintImageChip,
	paintVisualChip,
	placeCaretAfter,
	placeCaretAtEnd,
	placeCaretAtSerializedOffset,
	renderChip,
	scrollCaretIntoView,
	serializedOffset,
	serializeEditor,
} from "./composer-inline-dom";

export type { ComposerInlineImage };

export type ComposerInlineInputHandle = {
	/**
	 * Insert an inline token and focus the field.
	 * @param atEnd - when true, append to the end of the draft instead of the
	 *   current caret position.
	 */
	insertAtCursor: (token: string, atEnd?: boolean) => void;
	/** Return the underlying contenteditable element. */
	getEditorElement: () => HTMLElement | null;
	/** Focus the field and put the caret after the last chip / character. */
	focusAtEnd: () => void;
	/**
	 * Serialized caret from the last time the selection was inside the field.
	 * Survives focus moving to the PDF or note that triggered Add to chat.
	 */
	getCaretOffset: () => number | null;
	/**
	 * After the next controlled render of `value`, put the caret at `offset`
	 * instead of jumping to the end.
	 */
	setPendingCaret: (offset: number, value: string) => void;
	/**
	 * Report IME text that is still only in the DOM, treating the composition as
	 * finished. Returns that text, or null when nothing was being composed.
	 */
	flushComposition: () => string | null;
};

export type ComposerInlineInputProps = {
	id?: string;
	value: string;
	/**
	 * Fires once when an IME composition ends, not while it runs, unless a
	 * completion menu (`aria-expanded`) was open when it began.
	 */
	onValueChange: (text: string) => void;
	onComposingChange?: (composing: boolean) => void;
	onFocus?: () => void;
	onCaretChange?: (offset: number | null) => void;
	onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
	disabled?: boolean;
	compact?: boolean;
	/**
	 * Render outside a `<PromptInput>` form (e.g. inside the quick-action
	 * template editor): omits global composer-focus markers, skips form Enter
	 * submit, and ignores clipboard image attachments.
	 */
	standalone?: boolean;
	placeholder?: string;
	placeholderClassName?: string;
	autoFocus?: boolean;
	labelForPath: (path: string) => string;
	skillLabel: (skillId: string) => string;
	skillDescription?: (skillId: string) => string | undefined;
	commandDescription?: (name: string) => string | undefined;
	directoryPaths?: ReadonlySet<string>;
	paperPaths?: ReadonlySet<string>;
	visualDrafts?: readonly VisualDraft[];
	/**
	 * Inline image attachments for `{{img:id}}` chips. When omitted outside
	 * `standalone` mode, reads live files from `PromptInput` attachment context.
	 */
	attachedImages?: readonly ComposerInlineImage[];
	/** Hover a text-annotation reference. `leave` starts the card's close delay. */
	onSelectionPointer?: (
		phase: "enter" | "leave",
		id: string,
		anchor: HTMLElement,
	) => void;
	/** Hover a visual reference. `leave` starts the card's close delay. */
	onVisualPointer?: (
		phase: "enter" | "leave",
		id: string,
		anchor: HTMLElement,
	) => void;
	/** Hover an attached-image chip. `leave` starts the card's close delay. */
	onImagePointer?: (
		phase: "enter" | "leave",
		id: string,
		anchor: HTMLElement,
	) => void;
	/** Click any mention chip: open its file / Plaza entry, never delete it. */
	onOpenMention?: (path: string) => void;
	"aria-labelledby"?: string | undefined;
	"aria-label"?: string | undefined;
	"aria-expanded"?: boolean | undefined;
	"aria-autocomplete"?: HTMLAttributes<HTMLDivElement>["aria-autocomplete"];
	"aria-controls"?: string | undefined;
	"aria-activedescendant"?: string | undefined;
	className?: string;
};

export const ComposerInlineInput = forwardRef<
	ComposerInlineInputHandle,
	ComposerInlineInputProps
>(
	(
		{
			id,
			value,
			onValueChange,
			onComposingChange,
			onCaretChange,
			onFocus,
			onKeyDown,
			disabled,
			compact = false,
			standalone = false,
			placeholder,
			placeholderClassName,
			autoFocus,
			labelForPath,
			skillLabel,
			skillDescription,
			commandDescription,
			directoryPaths,
			paperPaths,
			visualDrafts = [],
			attachedImages,
			onSelectionPointer,
			onVisualPointer,
			onImagePointer,
			onOpenMention,
			className,
			...aria
		},
		ref,
	) => {
		const { t } = useTranslation("agent");
		const { scopeId } = useAgentSessionScope();
		const attachments = useOptionalPromptInputAttachments();
		const effectiveImages =
			attachedImages ?? (standalone ? [] : (attachments?.files ?? []));
		const editorRef = useRef<HTMLDivElement>(null);
		/** null until first paint so the initial `value` always hydrates into the DOM. */
		const lastValueRef = useRef<string | null>(null);
		const composingRef = useRef(false);
		/** A composition is running that the parent hears about only at its end. */
		const reportsPausedRef = useRef(false);
		const awaitingParentEchoRef = useRef(false);
		const { isBlockedByIme, isComposing, compositionProps } = useImeGuard();
		const renderedTokensRef = useRef<Set<string>>(new Set());
		const isFirstRenderRef = useRef(true);
		const caretOffsetRef = useRef<number | null>(null);
		const pendingCaretRef = useRef<{ offset: number; value: string } | null>(
			null,
		);

		// Report selection synchronously on input too. WebKit can deliver
		// selectionchange after the next keydown (e.g. a quick @ then Tab).
		const syncCaret = useCallback(() => {
			const root = editorRef.current;
			const selection = window.getSelection();
			if (!root || !selection?.rangeCount || document.activeElement !== root)
				return;
			const range = selection.getRangeAt(0);
			if (!root.contains(range.startContainer)) {
				onCaretChange?.(null);
				return;
			}
			const offset = serializedOffset(
				root,
				range.startContainer,
				range.startOffset,
			);
			caretOffsetRef.current = offset;
			// The parent does not have the composed text yet, so this offset would
			// not match its value.
			if (reportsPausedRef.current) return;
			onCaretChange?.(
				selection.isCollapsed &&
					(standalone || lastValueRef.current?.includes("@"))
					? offset
					: null,
			);
		}, [onCaretChange, standalone]);

		const emitFromDom = useCallback(() => {
			const root = editorRef.current;
			if (!root) return;
			const next = serializeEditor(root);
			const changed = next !== lastValueRef.current;
			lastValueRef.current = next;
			syncCaret();
			// A `compositionend` after a flush repeats text the parent already has.
			// It may have cleared or moved that draft since, and would send no echo.
			if (!changed) return;
			awaitingParentEchoRef.current = true;
			onValueChange(next);
		}, [onValueChange, syncCaret]);

		const scrollEditorToBottom = useCallback(() => {
			const root = editorRef.current;
			if (!root || document.activeElement !== root) return;
			root.scrollTop = root.scrollHeight;
		}, []);

		/**
		 * Keep the padding under the last line visible while appending. An edit
		 * further up keeps its scroll position, and skips the forced layout.
		 */
		const followCaretAtEnd = useCallback(() => {
			const root = editorRef.current;
			if (root && isCaretAtEnd(root)) scrollEditorToBottom();
		}, [scrollEditorToBottom]);

		const startComposition = () => {
			composingRef.current = true;
			// An open menu filters on the composed text. Decided once per
			// composition: WebKit can report an empty caret during `input`, which
			// closes the menu for a moment.
			reportsPausedRef.current = aria["aria-expanded"] !== true;
			compositionProps.onCompositionStart();
			onComposingChange?.(true);
		};

		const endComposition = () => {
			composingRef.current = false;
			reportsPausedRef.current = false;
			compositionProps.onCompositionEnd();
			onComposingChange?.(false);
			emitFromDom();
		};

		const flushComposition = () => {
			if (!composingRef.current) return null;
			endComposition();
			// The caller takes the text over: whatever it sets next (a cleared draft,
			// another session) must replace the DOM rather than wait for an echo.
			awaitingParentEchoRef.current = false;
			return lastValueRef.current;
		};
		const flushCompositionRef = useRef(flushComposition);
		flushCompositionRef.current = flushComposition;

		// Hiding the chat removes the field without a blur.
		useLayoutEffect(
			() => () => {
				flushCompositionRef.current();
			},
			[],
		);

		// WebKit sends `blur` without `focusout` when the window loses focus, and
		// React's onBlur listens to `focusout`.
		useEffect(() => {
			const root = editorRef.current;
			if (!root) return;
			const flush = () => {
				flushCompositionRef.current();
			};
			root.addEventListener("blur", flush);
			return () => root.removeEventListener("blur", flush);
		}, []);

		const renderValue = useCallback(
			(text: string) => {
				const root = editorRef.current;
				if (!root) return;
				root.replaceChildren();
				const parts = parseInlineTokenParts(text);
				if (parts.length === 0) {
					return;
				}
				const nextTokens = new Set<string>();
				for (const part of parts) {
					if (part.type === "text") {
						if (!part.value) continue;
						const lines = part.value.split("\n");
						lines.forEach((line, index) => {
							if (index > 0) root.appendChild(document.createElement("br"));
							if (line) root.appendChild(document.createTextNode(line));
						});
						continue;
					}
					const token = chipToken(part);
					if (token) nextTokens.add(token);
					const isNew =
						!isFirstRenderRef.current &&
						Boolean(token && !renderedTokensRef.current.has(token));
					const chip = renderChip(part, {
						labelForPath,
						skillLabel,
						skillDescription,
						commandDescription,
						directoryPaths,
						paperPaths,
						visualDrafts,
						attachedImages: effectiveImages,
						t,
						isNew,
					});
					root.appendChild(chip);
					root.appendChild(document.createTextNode(CARET_PAD));
				}
				renderedTokensRef.current = nextTokens;
				isFirstRenderRef.current = false;
			},
			[
				effectiveImages,
				labelForPath,
				skillLabel,
				skillDescription,
				commandDescription,
				directoryPaths,
				paperPaths,
				t,
				visualDrafts,
			],
		);

		useLayoutEffect(() => {
			const root = editorRef.current;
			const decision = decideComposerExternalValueSync({
				nextValue: value,
				lastKnownDomValue: lastValueRef.current,
				currentDomValue: root ? serializeEditor(root) : "",
				focused: Boolean(root && document.activeElement === root),
				composing: composingRef.current || isComposing,
				awaitingParentEcho: awaitingParentEchoRef.current,
			});
			if (decision === "skip") {
				awaitingParentEchoRef.current = false;
				return;
			}
			if (decision === "defer") return;
			awaitingParentEchoRef.current = false;
			lastValueRef.current = value;
			renderValue(value);
			const pending = pendingCaretRef.current;
			if (pending && pending.value === value && root) {
				pendingCaretRef.current = null;
				root.focus({ preventScroll: true });
				placeCaretAtSerializedOffset(root, pending.offset);
				caretOffsetRef.current = pending.offset;
				if (isCaretAtEnd(root) || !scrollCaretIntoView(root)) {
					scrollEditorToBottom();
				}
			} else if (root && document.activeElement === root) {
				placeCaretAtEnd(root);
				scrollEditorToBottom();
			}
		});

		useEffect(() => {
			if (!autoFocus) return;
			editorRef.current?.focus();
		}, [autoFocus]);

		useEffect(() => () => hideChipTooltip(), []);

		useImperativeHandle(
			ref,
			() => ({
				getEditorElement: () => editorRef.current,
				getCaretOffset: () => caretOffsetRef.current,
				focusAtEnd: () => {
					const root = editorRef.current;
					if (!root) return;
					root.focus({ preventScroll: true });
					placeCaretAtEnd(root);
					scrollEditorToBottom();
				},
				setPendingCaret: (offset: number, nextValue: string) => {
					pendingCaretRef.current = { offset, value: nextValue };
				},
				flushComposition: () => flushCompositionRef.current(),
				insertAtCursor: (token: string, atEnd = false) => {
					const root = editorRef.current;
					if (!root) return;
					root.focus();

					const selection = window.getSelection();
					let inserted: Node | null = null;

					// Render the token as a chip immediately so the user sees the
					// final card, not raw `{{sel:...}}` text.
					const parts = parseInlineTokenParts(token);
					if (parts.length === 1 && parts[0]?.type !== "text") {
						const chip = renderChip(parts[0], {
							labelForPath,
							skillLabel,
							skillDescription,
							commandDescription,
							directoryPaths,
							paperPaths,
							visualDrafts,
							attachedImages: effectiveImages,
							t,
							isNew: true,
						});
						inserted = chip;
					} else {
						inserted = document.createTextNode(token);
					}

					const pad = document.createTextNode(CARET_PAD);
					const hasValidRange =
						!atEnd &&
						selection &&
						selection.rangeCount > 0 &&
						root.contains(selection.getRangeAt(0).commonAncestorContainer);
					if (hasValidRange) {
						const range = selection.getRangeAt(0);
						range.deleteContents();
						range.insertNode(inserted);
						range.setStartAfter(inserted);
						range.insertNode(pad);
						placeCaretAfter(pad);
					} else {
						root.appendChild(inserted);
						root.appendChild(pad);
						placeCaretAfter(pad);
					}

					emitFromDom();
					followCaretAtEnd();
				},
			}),
			[
				effectiveImages,
				emitFromDom,
				followCaretAtEnd,
				labelForPath,
				scrollEditorToBottom,
				skillLabel,
				skillDescription,
				commandDescription,
				directoryPaths,
				paperPaths,
				t,
				visualDrafts,
			],
		);

		const handleInput = (_event: FormEvent<HTMLDivElement>) => {
			// The composed text is provisional: reporting each step would run the
			// parent's whole sync pipeline per keystroke.
			if (reportsPausedRef.current) syncCaret();
			else emitFromDom();
			followCaretAtEnd();
		};

		const handleCompositionUpdate = () => {
			// A composition can outlive a flush, e.g. when the window loses focus.
			if (!composingRef.current) startComposition();
		};

		const handleCompositionEnd = () => {
			endComposition();
			followCaretAtEnd();
		};

		const handleBlur = () => {
			flushComposition();
			onCaretChange?.(null);
		};

		const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
			if (
				composingRef.current ||
				isImeKeyboardEvent(event) ||
				(event.key === "Enter" && isBlockedByIme(event))
			) {
				return;
			}

			if (event.key === "Backspace" || event.key === "Delete") {
				const selection = window.getSelection();
				if (!selection || selection.rangeCount === 0) {
					onKeyDown?.(event);
					return;
				}

				// Range selection that touches one or more chips: delete the whole
				// touched chips atomically.
				if (!selection.isCollapsed) {
					const range = selection.getRangeAt(0);
					const root = editorRef.current;
					if (!root) {
						onKeyDown?.(event);
						return;
					}

					const touchedChips: HTMLElement[] = [];
					const walker = document.createTreeWalker(
						root,
						NodeFilter.SHOW_ELEMENT,
						{
							acceptNode: (node) => {
								const el = node as HTMLElement;
								if (!el.getAttribute(CHIP_ATTR)) return NodeFilter.FILTER_SKIP;
								return range.intersectsNode(el)
									? NodeFilter.FILTER_ACCEPT
									: NodeFilter.FILTER_SKIP;
							},
						},
					);
					while (walker.nextNode()) {
						touchedChips.push(walker.currentNode as HTMLElement);
					}

					if (touchedChips.length > 0) {
						event.preventDefault();
						const newRange = document.createRange();
						newRange.setStart(range.startContainer, range.startOffset);
						newRange.setEnd(range.endContainer, range.endOffset);

						// Extend range to fully cover chips at the boundaries.
						for (const chip of touchedChips) {
							const chipRange = document.createRange();
							chipRange.selectNode(chip);
							if (
								newRange.compareBoundaryPoints(
									Range.START_TO_START,
									chipRange,
								) > 0
							) {
								newRange.setStartBefore(chip);
							}
							if (
								newRange.compareBoundaryPoints(Range.END_TO_END, chipRange) < 0
							) {
								newRange.setEndAfter(chip);
							}
						}

						newRange.deleteContents();
						for (const chip of touchedChips) {
							if (chip.parentNode) chip.remove();
						}

						const caret = document.createRange();
						caret.setStart(newRange.startContainer, newRange.startOffset);
						caret.collapse(true);
						selection.removeAllRanges();
						selection.addRange(caret);
						emitFromDom();
						return;
					}
				}

				// Collapsed caret next to a chip.
				if (selection.isCollapsed) {
					const range = selection.getRangeAt(0);
					const root = editorRef.current;
					if (!root) {
						onKeyDown?.(event);
						return;
					}

					const found =
						event.key === "Backspace"
							? findChipBefore(root, range)
							: findChipAfter(root, range);
					if (found) {
						event.preventDefault();
						deleteChipElement(
							found.chip,
							found.pads,
							event.key === "Backspace" ? "before" : "after",
						);
						emitFromDom();
						return;
					}
				}
			}

			onKeyDown?.(event);
			if (event.defaultPrevented) return;

			if (!standalone && event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				const form = event.currentTarget.closest("form");
				const submitButton = form?.querySelector(
					'button[type="submit"]',
				) as HTMLButtonElement | null;
				if (submitButton?.disabled) return;
				form?.requestSubmit();
			}
		};

		const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
			event.preventDefault();
			if (!standalone && attachments?.enabled) {
				const files = filesFromDataTransfer(event.clipboardData);
				if (files.length > 0) {
					syncCaret();
					attachments.add(files);
					return;
				}
			}
			const text = event.clipboardData.getData("text/plain");
			if (!text) return;
			document.execCommand("insertText", false, text);
			emitFromDom();
		};

		useEffect(() => {
			document.addEventListener("selectionchange", syncCaret);
			return () => document.removeEventListener("selectionchange", syncCaret);
		}, [syncCaret]);

		useEffect(() => {
			const root = editorRef.current;
			if (!root) return;
			for (const node of root.querySelectorAll<HTMLElement>(
				`[${CHIP_ATTR}="visual"]`,
			)) {
				paintVisualChip(
					node,
					visualDrafts.find((item) => item.id === node.dataset.visualId),
					t,
				);
			}
		}, [t, visualDrafts]);

		useEffect(() => {
			const root = editorRef.current;
			if (!root) return;
			for (const node of root.querySelectorAll<HTMLElement>(
				`[${CHIP_ATTR}="image"]`,
			)) {
				paintImageChip(
					node,
					effectiveImages.find((item) => item.id === node.dataset.imageId),
					t,
				);
			}
		}, [effectiveImages, t]);

		const handleChipClick = (event: MouseEvent<HTMLDivElement>) => {
			const target = event.target as HTMLElement | null;
			const chip = target?.closest?.(`[${CHIP_ATTR}]`) as HTMLElement | null;
			if (!chip || !editorRef.current?.contains(chip)) return;
			const kind = chip.getAttribute(CHIP_ATTR);
			// Mention chips navigate: a stray click must not drop the reference.
			if (kind === "mention") {
				event.preventDefault();
				event.stopPropagation();
				onOpenMention?.(chip.dataset.path ?? "");
			}
			// Skill/command/reference chips stay in place on click; removal is
			// Backspace/Delete or the reference hover card.
		};

		const handleReferencePointer = (
			event: MouseEvent<HTMLDivElement>,
			phase: "enter" | "leave",
		) => {
			const target = event.target as HTMLElement | null;
			const chip = target?.closest?.(
				`[${CHIP_ATTR}="selection"], [${CHIP_ATTR}="visual"], [${CHIP_ATTR}="image"]`,
			) as HTMLElement | null;
			if (!chip || !editorRef.current?.contains(chip)) return;
			const kind = chip.getAttribute(CHIP_ATTR);
			if (phase === "leave") {
				const next = event.relatedTarget;
				if (next instanceof Node && chip.contains(next)) return;
				if (
					next instanceof Element &&
					next.closest(
						"[data-annotation-ui], [data-composer-chip='selection'], [data-composer-chip='visual'], [data-composer-chip='image']",
					)
				) {
					return;
				}
			}
			if (kind === "selection") {
				const id = chip.dataset.selectionId;
				if (id) onSelectionPointer?.(phase, id, chip);
				return;
			}
			if (kind === "visual") {
				const id = chip.dataset.visualId;
				if (id) onVisualPointer?.(phase, id, chip);
				return;
			}
			if (kind === "image") {
				const id = chip.dataset.imageId;
				if (id) onImagePointer?.(phase, id, chip);
			}
		};

		// `value` lags behind the DOM while composing.
		const isVisuallyEmpty =
			!isComposing &&
			parseInlineTokenParts(value).every(
				(part) =>
					part.type === "text" &&
					part.value.replaceAll(CARET_PAD, "").trim().length === 0,
			);

		return (
			<>
				{/* Keep PromptInput FormData happy; controlled submit prefers React state. */}
				{!standalone ? (
					<textarea
						name="message"
						className="sr-only"
						tabIndex={-1}
						readOnly
						aria-hidden
						value={stripInlineTokens(value)}
					/>
				) : null}
				<div
					className={cn(
						"relative flex min-h-0 flex-col",
						compact ? "min-w-0 flex-1" : "flex-1",
					)}
				>
					{isVisuallyEmpty && placeholder ? (
						<div
							aria-hidden
							className={cn(
								"pointer-events-none absolute inset-0 px-0 text-muted-foreground/80",
								compact
									? "py-0 text-sm leading-5"
									: "py-1 text-[15px] leading-6",
								placeholderClassName,
							)}
						>
							{placeholder}
						</div>
					) : null}
					{/* Contenteditable is required for inline chip DOM; not a plain textarea. */}
					{/* biome-ignore lint/a11y/useSemanticElements: chips must live inside the editable surface */}
					<div
						id={id}
						ref={editorRef}
						{...(standalone
							? {}
							: { [AGENT_COMPOSER_INPUT_ATTR]: scopeId ?? "" })}
						data-composer-inline-editor="true"
						role="textbox"
						aria-multiline="true"
						tabIndex={disabled ? -1 : 0}
						contentEditable={!disabled}
						suppressContentEditableWarning
						data-slot="input-group-control"
						className={cn(
							"agentero-scroll relative min-h-0 overflow-y-auto px-0 text-foreground outline-none",
							compact
								? "h-6 max-h-none min-w-0 flex-1 py-0 text-sm leading-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
								: "min-h-0 flex-1 py-1 text-[15px] leading-6",
							disabled && "opacity-60",
							className,
						)}
						onInput={handleInput}
						onFocus={() => {
							syncCaret();
							onFocus?.();
						}}
						onBlur={handleBlur}
						onKeyDown={handleKeyDown}
						onKeyUp={compositionProps.onKeyUp}
						onPaste={handlePaste}
						onClick={handleChipClick}
						onMouseOver={(event) => handleReferencePointer(event, "enter")}
						onMouseOut={(event) => handleReferencePointer(event, "leave")}
						onCompositionStart={startComposition}
						onCompositionUpdate={handleCompositionUpdate}
						onCompositionEnd={handleCompositionEnd}
						{...aria}
					/>
				</div>
			</>
		);
	},
);

ComposerInlineInput.displayName = "ComposerInlineInput";
