/**
 * Mode hint for layout element selection.
 *
 * Entering the mode used to explain itself only in the toggle's tooltip, so
 * the two things it adds — clicking keeps adding elements, and a held
 * modifier turns a drag into a crop — stayed undiscoverable. This capsule
 * states both for as long as the mode is on.
 *
 * It is the same capsule as the selection bars (PILL_SURFACE, FloatingPill),
 * centered in the viewer's top row, level with the toolbars at either corner.
 * It never takes the pointer, so the elements underneath it stay selectable.
 */

import type { ReactNode } from "react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { LayoutElementSelectIcon } from "@/components/icons/layout-element-select-icon";
import {
	FloatingPill,
	PILL_SURFACE,
	PillDivider,
	PillLabel,
} from "@/components/shared/pill";
import { cn } from "@/lib/core/utils";
import { isMacOS } from "@/lib/platform/tauri";

/** Key cap for a held or pressed key; a click is an icon, not a cap. */
function HintKey({ children }: { children: ReactNode }) {
	return (
		<kbd className="shrink-0 rounded border border-border/60 bg-muted/60 px-1 font-sans text-[0.625rem] text-muted-foreground leading-3.5">
			{children}
		</kbd>
	);
}

export const PdfElementSelectionHint = memo(function PdfElementSelectionHint({
	active,
}: {
	active: boolean;
}) {
	const { t } = useTranslation("viewer");
	// The gesture accepts either Alt or Meta; name the one each platform
	// prints on the key, the same way `formatShortcut` does.
	const cropKey = isMacOS() ? "⌥" : "Alt";

	return (
		// The toolbars' own row (top-2), centered between them.
		<FloatingPill show={active} side="top" className="top-2 z-10 px-2">
			<div
				data-pdf-chrome
				className={cn(
					"pointer-events-none max-w-full flex-wrap justify-center px-3",
					PILL_SURFACE,
				)}
			>
				<PillLabel className="mr-1 flex items-center gap-1 whitespace-nowrap">
					<LayoutElementSelectIcon className="size-3.5 shrink-0 text-primary" />
					{t("figures.hintMultiSelect")}
				</PillLabel>
				<PillDivider />
				<PillLabel className="mr-1 flex items-center gap-1 whitespace-nowrap pl-2">
					<HintKey>{cropKey}</HintKey>
					{t("figures.hintCropDrag")}
				</PillLabel>
				<PillDivider />
				<PillLabel className="flex items-center gap-1 whitespace-nowrap pl-2">
					<HintKey>Esc</HintKey>
					{t("figures.hintExit")}
				</PillLabel>
			</div>
		</FloatingPill>
	);
});
