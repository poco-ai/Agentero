/**
 * Shared PDF floating chrome surfaces (Apple-style materials).
 *
 * Small chips (toolbars / find / bottom bar) are lighter glass.
 * Side panels are thicker (stronger blur + shadow).
 * Selection cards stay near-opaque for long-form readability.
 * Mark hosts with `data-pdf-chrome` so reduced-transparency can frost them.
 */

/** Compact HUD chips: top toolbars, bottom bar, find bar, page-edge tabs. */
export const PDF_CHROME_CHIP = "apple-glass-dock text-foreground";

/** Auto-hide chrome: materialize (opacity + slight rise), not a plain fade. */
export const PDF_CHROME_VIS =
	"transition-[opacity,transform] duration-(--motion-duration-normal) ease-(--motion-ease-out) motion-reduce:transition-opacity motion-reduce:duration-(--motion-duration-fast)";

export const PDF_CHROME_VIS_SHOW = "translate-y-0 scale-100 opacity-100";

export const PDF_CHROME_VIS_HIDE =
	"-translate-y-1 scale-[0.98] opacity-0 motion-reduce:translate-y-0 motion-reduce:scale-100";

/**
 * Left outline / references / figures panel.
 * Heavier material than chips; enters from the left (spatial consistency).
 * Full reading height: the rail is an overlay, so it covers the bottom page /
 * zoom bar instead of shortening itself to leave the bar a lane. The bar sits
 * below it in the stack (`pdf-bottom-bar` z-10 vs z-(--z-panel) here).
 */
export const PDF_SIDE_PANEL =
	"apple-glass-popover absolute top-0 bottom-0 left-0 z-(--z-panel) w-80 select-none border-r border-(--hairline) pt-11 pb-2 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-left-2 motion-safe:duration-(--motion-duration-normal) motion-reduce:animate-none";

/** Ask / translate / preview cards — unified glass surface for dense text. */
export const PDF_FLOAT_CARD =
	"apple-glass-popover rounded-card text-foreground";
