/**
 * Interaction tones shared by sidebar tree rows, the writing outline and the
 * Zen session list: muted at rest, primary text color while hovered. Unselected
 * hover, keyboard cursor, and selected rows share the exact same flat
 * theme-tinted fill (`--selected-tint-bg`) with no shadow, blur, or left bar;
 * selected rows distinguish themselves through medium weight and tinted ink.
 */
const TREE_ROW_TEXT_STATE = "text-muted-foreground hover:text-foreground";

/** Row interaction states shared by the reading tree and the writing sidebar. */
export const FILE_TREE_ROW_STATE = `${TREE_ROW_TEXT_STATE} transition-colors duration-(--motion-duration-micro) ease-(--motion-ease-out) hover:bg-(--selected-tint-bg) active:not-has-[[data-tex-compile]:active]:bg-(--selected-tint-bg) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/50`;
export const FILE_TREE_ROW_SELECTED_STATE =
	"bg-(--selected-tint-bg) font-medium text-(--selected-tint-ink) transition-colors duration-(--motion-duration-micro) ease-(--motion-ease-out) focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/50 [&_svg]:text-(--selected-tint-ink)";
/** Keyboard cursor: matches the exact hover/selected fill with neutral ink. */
export const FILE_TREE_ROW_CURSOR_STATE =
	"bg-(--selected-tint-bg) text-foreground";

/**
 * Icon actions inside a row (archive, more) fade in where the resting
 * timestamp sits. Both resting and selected rows use a soft translucent tint
 * so actions blend cleanly over the shared row fill.
 */
export const TREE_ROW_ACTION_STATE = `${TREE_ROW_TEXT_STATE} hover:bg-primary/15`;
export const TREE_ROW_ACTION_SELECTED_STATE =
	"text-(--selected-tint-ink)/80 hover:bg-primary/15 hover:text-(--selected-tint-ink)";

/** Content inset shared by every row: base padding plus one step per level. */
export const TREE_ROW_INSET_PX = 10;
export const TREE_ROW_INDENT_STEP_PX = 12;
