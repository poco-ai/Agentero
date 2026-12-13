"use client";

import { useEquationInput } from "@platejs/math/react";
import { CornerDownLeftIcon, RadicalIcon } from "lucide-react";
import type { TEquationElement } from "platejs";
import {
	createPrimitiveComponent,
	PlateElement,
	type PlateElementProps,
	useEditorRef,
	useElement,
	useReadOnly,
	useSelected,
} from "platejs/react";
import * as React from "react";
import { memo, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useMarkdownExportMode } from "@/components/editor/markdown-export-mode-context";
import { MathCopy } from "@/components/markdown/math-copy";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useInView } from "@/hooks/use-in-view";
import { cn } from "@/lib/core/utils";
import { renderKatexToElement } from "@/lib/math/katex-cache";

const inlineKatexOptions: katex.KatexOptions = {
	displayMode: false,
	errorColor: "#cc0000",
	fleqn: false,
	leqno: false,
	output: "htmlAndMathml",
	strict: "warn",
	throwOnError: false,
	trust: false,
};

const displayKatexOptions: katex.KatexOptions = {
	...inlineKatexOptions,
	displayMode: true,
};

const Textarea = React.forwardRef<
	HTMLTextAreaElement,
	React.ComponentProps<"textarea">
>((props, ref) => <textarea ref={ref} {...props} />);
Textarea.displayName = "EquationTextarea";

const EquationInput = createPrimitiveComponent(Textarea)({
	propsHook: useEquationInput,
});

const EQUATION_BOX_CACHE_LIMIT = 512;
const EQUATION_EVICT_DELAY_MS = 180;

export type EquationBox = {
	width: number;
	height: number;
	baselineDepth: number;
};

const EMPTY_EQUATION_BOX: EquationBox = {
	width: 0,
	height: 0,
	baselineDepth: 0,
};

const equationBoxCache = new Map<string, EquationBox>();

function equationBoxCacheKey(tex: string, displayMode: boolean): string {
	return `${displayMode ? "1" : "0"}\u0000${tex}`;
}

function getCachedEquationBox(
	tex: string,
	displayMode: boolean,
): EquationBox | undefined {
	if (!tex) return undefined;
	const key = equationBoxCacheKey(tex, displayMode);
	const cached = equationBoxCache.get(key);
	if (!cached) return undefined;
	equationBoxCache.delete(key);
	equationBoxCache.set(key, cached);
	return cached;
}

function setCachedEquationBox(
	tex: string,
	displayMode: boolean,
	box: EquationBox,
): void {
	if (!tex || box.height <= 0) return;
	const key = equationBoxCacheKey(tex, displayMode);
	equationBoxCache.delete(key);
	equationBoxCache.set(key, box);
	while (equationBoxCache.size > EQUATION_BOX_CACHE_LIMIT) {
		const oldest = equationBoxCache.keys().next().value;
		if (typeof oldest !== "string") break;
		equationBoxCache.delete(oldest);
	}
}

/** Test helper: drop cached equation footprints between tests. */
export function resetEquationBoxCache(): void {
	equationBoxCache.clear();
}

/**
 * Measure a rendered KaTeX container's box and (for inline equations) how far
 * the box extends below the first-line baseline.
 */
export function measureEquationBox(
	container: HTMLElement,
	measureBaseline: boolean,
): EquationBox {
	if (!measureBaseline) {
		const rect = container.getBoundingClientRect();
		return { width: rect.width, height: rect.height, baselineDepth: 0 };
	}
	const probe = container.ownerDocument.createElement("span");
	probe.setAttribute("aria-hidden", "true");
	probe.dataset.equationBaselineProbe = "";
	probe.style.display = "inline-block";
	probe.style.width = "0";
	probe.style.height = "0";
	probe.style.verticalAlign = "baseline";
	container.prepend(probe);
	const rect = container.getBoundingClientRect();
	const probeRect = probe.getBoundingClientRect();
	probe.remove();

	let baselineDepth = 0;
	if (
		rect.height > 0 &&
		probeRect.bottom > rect.top &&
		probeRect.bottom <= rect.bottom
	) {
		baselineDepth = Math.min(
			rect.height,
			Math.max(0, rect.bottom - probeRect.bottom),
		);
	}
	return { width: rect.width, height: rect.height, baselineDepth };
}

/**
 * Replace a KaTeX subtree with a lightweight footprint placeholder while
 * evicted. For inline equations inside `inline-flex items-baseline`, CSS
 * ignores `vertical-align` on flex items; a single zero-width inline-block
 * strut establishes the exact first-line baseline inside both flex and plain
 * inline containers.
 */
export function applyEvictedEquationPlaceholder(
	container: HTMLElement,
	box: EquationBox,
	{
		preserveBox,
		preserveHeight,
	}: { preserveBox: boolean; preserveHeight: boolean },
): void {
	if (preserveBox) {
		container.style.display = "inline-block";
		container.style.width = `${box.width}px`;
		container.style.height = `${box.height}px`;
		if (box.height > 0 && box.baselineDepth > 0) {
			container.style.lineHeight = "0";
			container.style.fontSize = "0";
			const strut = container.ownerDocument.createElement("span");
			strut.setAttribute("aria-hidden", "true");
			strut.dataset.equationBaselineStrut = "";
			strut.style.display = "inline-block";
			strut.style.width = "0";
			strut.style.height = `${box.height}px`;
			strut.style.verticalAlign = `-${box.baselineDepth}px`;
			container.replaceChildren(strut);
			return;
		}
		container.style.lineHeight = "";
		container.style.fontSize = "";
	} else if (preserveHeight) {
		container.style.minHeight = `${box.height > 0 ? box.height : 64}px`;
	}
	container.replaceChildren();
}

export function clearEvictedEquationPlaceholderStyles(
	container: HTMLElement,
): void {
	container.style.display = "";
	container.style.width = "";
	container.style.height = "";
	container.style.lineHeight = "";
	container.style.fontSize = "";
	container.style.minHeight = "";
}

function useCachedEquationElement({
	texExpression,
	katexRef,
	options,
	enabled,
	preserveHeight = false,
	preserveBox = false,
	renderMode,
}: {
	texExpression: string;
	katexRef: React.RefObject<HTMLElement | null>;
	options: katex.KatexOptions;
	enabled: boolean;
	preserveHeight?: boolean;
	preserveBox?: boolean;
	renderMode: "read" | "edit" | "export";
}) {
	const displayMode = Boolean(options.displayMode);
	// Footprint of the last render. Eviction must not change the box: a display
	// formula collapsing would change the document height, and an inline one
	// changing width or baseline would re-wrap or shift its line — either way
	// every element after it moves, which drags other formulas across their
	// in-view thresholds and makes the document shake.
	const boxRef = React.useRef<EquationBox>(
		getCachedEquationBox(texExpression, displayMode) ?? EMPTY_EQUATION_BOX,
	);
	const boxTexRef = React.useRef(texExpression);

	// biome-ignore lint/correctness/useExhaustiveDependencies: katexRef is a stable DOM container; only TeX changes and mode switches that move it should trigger re-render.
	useEffect(() => {
		const container = katexRef.current;
		if (!container) return;
		if (boxTexRef.current !== texExpression) {
			boxTexRef.current = texExpression;
			boxRef.current =
				getCachedEquationBox(texExpression, displayMode) ?? EMPTY_EQUATION_BOX;
		}
		if (!enabled) {
			if (texExpression.length === 0) {
				clearEvictedEquationPlaceholderStyles(container);
				container.replaceChildren();
				return;
			}
			// Eviction is the whole point of `keepAlive: false`: a rendered KaTeX
			// formula is hundreds of nodes, and a math-heavy note that has been
			// scrolled through would otherwise keep every one of them in the DOM
			// forever, making each later style/layout pass cost hundreds of ms.
			const box =
				boxRef.current.height > 0
					? boxRef.current
					: (getCachedEquationBox(texExpression, displayMode) ??
						boxRef.current);
			boxRef.current = box;
			applyEvictedEquationPlaceholder(container, box, {
				preserveBox,
				preserveHeight,
			});
			return;
		}
		clearEvictedEquationPlaceholderStyles(container);
		renderKatexToElement(texExpression, options, container);
		const measured = measureEquationBox(container, preserveBox);
		boxRef.current = measured;
		setCachedEquationBox(texExpression, displayMode, measured);
	}, [enabled, texExpression, options, renderMode]);
}

function EquationPopoverContent({
	isInline,
	open,
	setOpen,
	placeholder,
}: {
	isInline: boolean;
	open: boolean;
	setOpen: (open: boolean) => void;
	placeholder: string;
}) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const element = useElement<TEquationElement>();
	const { t } = useTranslation("editor");

	if (readOnly) return null;

	const onClose = () => {
		setOpen(false);
		editor.tf.select(element, { focus: true, next: isInline });
	};

	return (
		<PopoverContent
			className="flex gap-2"
			data-equation-editor={editor.id}
			onEscapeKeyDown={(e) => e.preventDefault()}
			contentEditable={false}
		>
			<EquationInput
				className="agentero-scroll max-h-[50vh] grow resize-none rounded-md border bg-transparent p-2 text-sm outline-none"
				state={{ isInline, open, onClose }}
				placeholder={placeholder}
				autoFocus
			/>
			<div className="flex items-center justify-end gap-2">
				<TooltipProvider delayDuration={300}>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								aria-label={t("equation.apply")}
								onClick={onClose}
								className="text-muted-foreground"
							>
								<CornerDownLeftIcon className="size-3.5" aria-hidden />
							</Button>
						</TooltipTrigger>
						<TooltipContent sideOffset={4}>
							{t("equation.apply")}
						</TooltipContent>
					</Tooltip>
				</TooltipProvider>
				<MathCopy tex={element.texExpression} />
			</div>
		</PopoverContent>
	);
}

function equationPropsEqual(
	prev: PlateElementProps<TEquationElement>,
	next: PlateElementProps<TEquationElement>,
): boolean {
	return (
		prev.element.texExpression === next.element.texExpression &&
		prev.element.type === next.element.type
	);
}

export const EquationElement = memo(function EquationElement(
	props: PlateElementProps<TEquationElement>,
) {
	const selected = useSelected();
	const [open, setOpen] = React.useState(false);
	const katexRef = React.useRef<HTMLDivElement | null>(null);
	const wrapperRef = React.useRef<HTMLDivElement | null>(null);
	const exportMode = useMarkdownExportMode();
	const readOnly = useReadOnly();
	// Same reasoning as the inline element: a display formula is hundreds of
	// nodes, so scrolled-past ones must give theirs back.
	const inView = useInView(wrapperRef, {
		enabled: !exportMode,
		keepAlive: false,
		rootMargin: "1200px 0px",
		evictDelayMs: EQUATION_EVICT_DELAY_MS,
	});

	useCachedEquationElement({
		texExpression: props.element.texExpression,
		katexRef,
		options: displayKatexOptions,
		enabled: inView,
		// Display formulas are tall; collapsing them on eviction would change the
		// document height and shift the scroll.
		preserveHeight: true,
		renderMode: exportMode ? "export" : readOnly ? "read" : "edit",
	});
	const formula = (
		<div
			ref={katexRef}
			className="agentero-scroll-both agentero-scroll-x-only w-full min-w-0 overflow-x-auto overflow-y-hidden py-1 text-center [&_.katex-display]:my-0 [&_.katex-display]:min-w-max"
		/>
	);

	return (
		<PlateElement
			{...props}
			className="my-2 block w-full min-w-0 rounded-sm hover:bg-primary/10 data-[selected=true]:bg-primary/10"
			data-selected={selected}
		>
			<div ref={wrapperRef}>
				{readOnly ? (
					exportMode ? (
						formula
					) : (
						<MathCopy as="div" className="flex w-full items-center px-2 py-2">
							{formula}
						</MathCopy>
					)
				) : (
					<Popover open={open} onOpenChange={setOpen} modal={false}>
						<PopoverTrigger asChild>
							<button
								type="button"
								className={cn(
									"group flex w-full min-w-0 cursor-pointer select-none items-stretch justify-center rounded-sm",
									props.element.texExpression.length === 0
										? "bg-muted p-3"
										: "px-2 py-2",
								)}
								contentEditable={false}
							>
								{props.element.texExpression.length > 0 ? (
									formula
								) : (
									<span className="flex h-7 items-center gap-2 text-muted-foreground text-sm">
										<RadicalIcon className="size-5 text-muted-foreground/80" />
										<span>Add a TeX equation</span>
									</span>
								)}
							</button>
						</PopoverTrigger>
						<EquationPopoverContent
							isInline={false}
							open={open}
							setOpen={setOpen}
							placeholder="E = mc^2"
						/>
					</Popover>
				)}
			</div>
			{props.children}
		</PlateElement>
	);
}, equationPropsEqual);

export const InlineEquationElement = memo(function InlineEquationElement(
	props: PlateElementProps<TEquationElement>,
) {
	const selected = useSelected();
	const [open, setOpen] = React.useState(false);
	const katexRef = React.useRef<HTMLSpanElement | null>(null);
	// Observed instead of `katexRef`: KaTeX is written into the katex span
	// imperatively, so React must never reconcile its children. The measured
	// element is the wrapper, which carries the size placeholder while deferred.
	const wrapperRef = React.useRef<HTMLSpanElement | null>(null);

	// Inline formulas are the reason a math-heavy note stalls on resize: KaTeX
	// expands each one into tens to hundreds of spans, so ~5600 inline formulas
	// put ~200k nodes in the DOM and every style/layout pass then costs hundreds
	// of milliseconds. Only the equations near the viewport stay expanded; an
	// evicted one keeps its rendered footprint so the line does not re-wrap.
	const exportMode = useMarkdownExportMode();
	const readOnly = useReadOnly();
	// `keepAlive: false`: the node count is the cost, so a formula that scrolls far
	// off screen has to give its nodes back. The wide rootMargin keeps that churn
	// well outside the viewport.
	const inView = useInView(wrapperRef, {
		enabled: !exportMode,
		keepAlive: false,
		rootMargin: "1200px 0px",
		evictDelayMs: EQUATION_EVICT_DELAY_MS,
	});
	useCachedEquationElement({
		texExpression: props.element.texExpression,
		katexRef,
		options: inlineKatexOptions,
		enabled: inView,
		preserveBox: true,
		renderMode: exportMode ? "export" : readOnly ? "read" : "edit",
	});
	const formula = (
		<span
			ref={katexRef}
			className={cn(
				props.element.texExpression.length === 0 && "hidden",
				"min-w-0 max-w-full font-mono leading-normal",
			)}
		/>
	);

	return (
		<PlateElement
			{...props}
			className={cn(
				"mx-0.5 inline-flex max-w-full items-baseline rounded-sm align-baseline",
				!readOnly && "select-none",
			)}
		>
			<span ref={wrapperRef} className="inline-flex max-w-full items-baseline">
				{readOnly ? (
					<span className="inline-flex max-w-full items-baseline px-1 py-0.5">
						{exportMode ? formula : <MathCopy>{formula}</MathCopy>}
					</span>
				) : (
					<Popover open={open} onOpenChange={setOpen} modal={false}>
						<PopoverTrigger asChild>
							<span
								className={cn(
									"inline-flex max-w-full cursor-pointer items-baseline rounded-sm px-1 py-0.5 align-baseline hover:bg-primary/10",
									selected && "bg-primary/10",
									props.element.texExpression.length === 0 &&
										"text-muted-foreground",
								)}
								contentEditable={false}
							>
								{formula}
								{props.element.texExpression.length === 0 && (
									<span className="inline-flex items-center gap-1">
										<RadicalIcon className="size-4" />
										equation
									</span>
								)}
							</span>
						</PopoverTrigger>
						<EquationPopoverContent
							isInline
							open={open}
							setOpen={setOpen}
							placeholder="E = mc^2"
						/>
					</Popover>
				)}
			</span>
			{props.children}
		</PlateElement>
	);
}, equationPropsEqual);
