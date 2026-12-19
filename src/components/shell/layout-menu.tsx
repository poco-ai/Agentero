import { PanelsTopLeft } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type LayoutPresetCardId,
	LayoutPresetPreview,
} from "@/components/shell/layout-preset-preview";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { useUiStore } from "@/hooks/use-app-stores";
import { cn } from "@/lib/core/utils";
import type { LayoutMode } from "@/lib/shell/ui-store";
import { dockHandle } from "@/lib/workspace/dock-registry";
import {
	resolveActivePdfHandle,
	subscribePdfHandles,
} from "@/lib/workspace/viewer/pdf-viewer-registry";

type LayoutMenuProps = {
	value: LayoutMode;
	onValueChange: (mode: Exclude<LayoutMode, "custom">) => void;
	onToggleImmersive: () => void;
};

const PRESET_OPTIONS: ReadonlyArray<{
	id: LayoutPresetCardId;
	labelKey:
		| "titlebar.layoutAgent"
		| "titlebar.layoutNotes"
		| "titlebar.layoutReading"
		| "titlebar.layoutImmersive";
}> = [
	{ id: "agent", labelKey: "titlebar.layoutAgent" },
	{ id: "notes", labelKey: "titlebar.layoutNotes" },
	{ id: "reading", labelKey: "titlebar.layoutReading" },
	{ id: "immersive", labelKey: "titlebar.layoutImmersive" },
];

/** Title-bar popover for the visual paper-reading workbench layout presets. */
export function LayoutMenu({
	value,
	onValueChange,
	onToggleImmersive,
}: LayoutMenuProps) {
	const { t } = useTranslation("app");
	const [open, setOpen] = useState(false);
	const [, bumpPdfCheck] = useReducer((count: number) => count + 1, 0);
	const closeTimer = useRef<number | undefined>(undefined);
	/** Clicked open: hover-out must not dismiss it; outside click still does. */
	const pinned = useRef(false);
	const openedByHover = useRef(false);
	const cardRefs = useRef<Array<HTMLButtonElement | null>>([]);
	const immersiveReading = useUiStore((s) => s.immersiveReading);

	const isReading =
		value === "reading" || Boolean(dockHandle()?.isMaximizedPanel?.());
	const selected = isReading ? "reading" : value === "custom" ? "" : value;
	const hasActivePdf = Boolean(resolveActivePdfHandle());

	const cancelClose = () => window.clearTimeout(closeTimer.current);
	const scheduleClose = () => {
		cancelClose();
		if (pinned.current) return;
		closeTimer.current = window.setTimeout(() => setOpen(false), 150);
	};

	const closeMenu = () => {
		cancelClose();
		pinned.current = false;
		openedByHover.current = false;
		setOpen(false);
	};

	const handleOpenChange = (next: boolean) => {
		if (!next) {
			pinned.current = false;
			openedByHover.current = false;
		}
		setOpen(next);
	};

	useEffect(() => subscribePdfHandles(bumpPdfCheck), []);
	useEffect(() => () => window.clearTimeout(closeTimer.current), []);

	const moveFocus = (fromIndex: number, step: number) => {
		const count = PRESET_OPTIONS.length;
		for (let offset = 1; offset <= count; offset += 1) {
			const nextIndex = (fromIndex + step * offset + count) % count;
			const target = cardRefs.current[nextIndex];
			if (target && !target.disabled) {
				target.focus();
				return;
			}
		}
	};

	const handleGridKeyDown = (
		event: React.KeyboardEvent<HTMLFieldSetElement>,
	) => {
		const activeEl =
			document.activeElement instanceof HTMLButtonElement
				? document.activeElement
				: null;
		const currentIndex = activeEl ? cardRefs.current.indexOf(activeEl) : -1;
		if (currentIndex === -1) return;

		if (event.key === "ArrowRight") {
			event.preventDefault();
			moveFocus(currentIndex, 1);
		} else if (event.key === "ArrowLeft") {
			event.preventDefault();
			moveFocus(currentIndex, -1);
		} else if (event.key === "ArrowDown") {
			event.preventDefault();
			const target = cardRefs.current[(currentIndex + 2) % 4];
			if (target && !target.disabled) target.focus();
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			const target = cardRefs.current[(currentIndex + 2) % 4];
			if (target && !target.disabled) target.focus();
		} else if (event.key === "Home") {
			event.preventDefault();
			const first = cardRefs.current.find((el) => el && !el.disabled);
			first?.focus();
		} else if (event.key === "End") {
			event.preventDefault();
			const last = [...cardRefs.current]
				.reverse()
				.find((el) => el && !el.disabled);
			last?.focus();
		}
	};

	const handleSelect = (id: LayoutPresetCardId) => {
		if (id === "immersive") {
			if (!hasActivePdf) return;
			onToggleImmersive();
		} else {
			onValueChange(id);
		}
		closeMenu();
	};

	return (
		<Popover open={open} onOpenChange={handleOpenChange} modal={false}>
			<PopoverTrigger asChild>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label={t("titlebar.layout")}
					className="active:scale-95 data-[state=open]:bg-muted data-[state=open]:text-foreground"
					onClick={(event) => {
						openedByHover.current = false;
						// Hover already opened the menu. Prevent Radix's trigger toggle
						// from closing it, and pin it open instead.
						if (open && !pinned.current) {
							event.preventDefault();
							pinned.current = true;
						} else if (!open) {
							pinned.current = true;
						}
					}}
					onMouseEnter={() => {
						cancelClose();
						if (!open) {
							pinned.current = false;
							openedByHover.current = true;
							setOpen(true);
						}
					}}
					onMouseLeave={scheduleClose}
				>
					<PanelsTopLeft className="size-3.5" />
				</Button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				sideOffset={4}
				className="apple-glass-popover w-[272px] gap-2 rounded-xl border border-foreground/[0.08] p-2.5 text-xs ring-0"
				onMouseEnter={cancelClose}
				onMouseLeave={scheduleClose}
				onOpenAutoFocus={(event) => {
					if (openedByHover.current) event.preventDefault();
				}}
				onCloseAutoFocus={(event) => {
					if (openedByHover.current) event.preventDefault();
				}}
			>
				<div className="px-0.5 font-semibold text-[11px] text-muted-foreground tracking-wide">
					{t("titlebar.layoutModes")}
				</div>
				<fieldset
					aria-label={t("titlebar.layoutModes")}
					onKeyDown={handleGridKeyDown}
					className="m-0 grid min-w-0 grid-cols-2 gap-1.5 border-0 p-0"
				>
					{PRESET_OPTIONS.map((option, index) => {
						const isImmersive = option.id === "immersive";
						const disabled = isImmersive && !hasActivePdf;
						const active = isImmersive
							? immersiveReading
							: selected === option.id;

						return (
							<button
								key={option.id}
								ref={(el) => {
									cardRefs.current[index] = el;
								}}
								type="button"
								disabled={disabled}
								aria-pressed={active}
								onClick={() => handleSelect(option.id)}
								className={cn(
									"apple-press flex flex-col gap-1.5 rounded-lg border p-1.5 text-left outline-none transition-[border-color,background-color,box-shadow,color] duration-(--motion-duration-fast) ease-(--motion-ease-out) focus-visible:ring-1 focus-visible:ring-ring",
									disabled
										? "cursor-not-allowed border-border/60 bg-muted/25 text-muted-foreground opacity-45"
										: active
											? "cursor-pointer border-brand/70 bg-brand/[0.07] text-foreground ring-1 ring-brand/25"
											: "cursor-pointer border-border/70 bg-muted/35 text-muted-foreground hover:border-border hover:bg-muted/60 hover:text-foreground",
								)}
							>
								<LayoutPresetPreview preset={option.id} active={active} />
								<span className="flex w-full items-center justify-center gap-1 px-0.5">
									{active ? (
										<span
											className="size-1.5 shrink-0 rounded-full bg-brand"
											aria-hidden="true"
										/>
									) : null}
									<span
										className={cn(
											"truncate font-medium text-[11px] leading-tight",
											active ? "text-brand" : "text-foreground/85",
										)}
									>
										{t(option.labelKey)}
									</span>
								</span>
							</button>
						);
					})}
				</fieldset>
			</PopoverContent>
		</Popover>
	);
}
