import type { ReactNode, Ref } from "react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { LayoutElementSelectIcon } from "@/components/icons/layout-element-select-icon";
import {
	SelectionToolbar,
	SelectionToolbarDivider,
} from "@/components/selection/selection-toolbar";
import { FloatingPill } from "@/components/shared/pill";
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
	hintRef,
}: {
	active: boolean;
	hintRef: Ref<HTMLDivElement>;
}) {
	const { t } = useTranslation("viewer");
	// The gesture accepts either Alt or Meta; name the one each platform
	// prints on the key, the same way `formatShortcut` does.
	const cropKey = isMacOS() ? "⌥" : "Alt";

	return (
		// Leave room for the page and zoom controls below the hint.
		<FloatingPill show={active} className="bottom-14 z-10 px-2">
			<SelectionToolbar
				ref={hintRef}
				role="status"
				data-pdf-chrome
				className="pointer-events-none h-auto min-h-8 flex-wrap justify-center gap-x-1.5 gap-y-1 px-2 py-1 text-xs text-foreground"
			>
				<span className="flex items-center gap-1 whitespace-nowrap">
					<LayoutElementSelectIcon className="size-3.5 shrink-0 text-primary" />
					{t("figures.hintMultiSelect")}
				</span>
				<SelectionToolbarDivider />
				<span className="flex items-center gap-1 whitespace-nowrap">
					<HintKey>{cropKey}</HintKey>
					{t("figures.hintCropDrag")}
				</span>
				<SelectionToolbarDivider />
				<span className="flex items-center gap-1 whitespace-nowrap">
					<HintKey>Esc</HintKey>
					{t("figures.hintExit")}
				</span>
			</SelectionToolbar>
		</FloatingPill>
	);
});
