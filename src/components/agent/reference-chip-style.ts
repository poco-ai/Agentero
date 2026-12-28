/**
 * Inline references read as coloured text, not boxes: they inherit the size and
 * line height of the sentence they sit in, so the baseline stays shared. A box
 * exactly one line high can align to the top of the line without stretching it.
 */
const INLINE_REFERENCE = "align-top rounded-sm";

/** Mentions, skills, commands, and files in sent user messages. */
export const SENT_MESSAGE_CHIP_CLASS =
	"align-top -mx-0.5 inline-flex max-w-[12rem] min-w-0 items-center gap-0.5 rounded-md px-1 text-(--composer-token-ink) transition-colors duration-150 hover:bg-primary/10";

/** Shared hover tooltip timing and card styling for composer and sent chips. */
export const CHIP_TOOLTIP_DELAY_MS = 250;
export const CHIP_TOOLTIP_CONTENT_CLASS =
	"max-w-[min(20rem,calc(100vw-1rem))] rounded-md bg-popover px-3 py-2 text-popover-foreground text-xs shadow-raised ring-1 ring-foreground/10";
export const CHIP_TOOLTIP_ICON_CLASS = "size-3.5 shrink-0 opacity-80";
export const CHIP_TOOLTIP_DESCRIPTION_CLASS =
	"mt-1.5 line-clamp-4 break-words text-muted-foreground text-xs leading-relaxed";

const QUOTE_CHIP = `composer-inline-chip ${INLINE_REFERENCE} ml-px mr-[3px] inline-block whitespace-nowrap hover:bg-primary/5`;

/** A quote or crop in the composer. The right margin leaves room for the caret. */
export const REFERENCE_CHIP_CLASS = `${QUOTE_CHIP} max-w-[min(20rem,calc(100%-6rem))] text-brand-ink`;

/** The same in a sent message, whose bubble needs a darker blue. */
export const SENT_REFERENCE_CHIP_CLASS = `${QUOTE_CHIP} max-w-[min(20rem,100%)] text-[color-mix(in_oklch,var(--brand-ink)_80%,var(--foreground))]`;

export const REFERENCE_ROW_CLASS = "flex max-w-full items-center gap-0.5";
export const REFERENCE_LABEL_CLASS = "min-w-0 truncate";

/** Formula crops come off a white page; dark mode must not tint around them. */
export const FORMULA_CROP_CLASS = "bg-white p-2";
