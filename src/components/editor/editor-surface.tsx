"use client";
import type { PlateContentProps } from "platejs/react";
import {
	PlateContainer,
	PlateContent,
	useComposedRef,
	useEditorContainerRef,
	useEditorRef,
} from "platejs/react";
import { type ComponentProps, type RefObject, useEffect } from "react";
import { cn } from "@/lib/core/utils";
import { markOnce } from "@/lib/platform/perf";

const editorContainerClassName = cn(
	// Neutral selection (not brand blue) so selected text stays readable in light/dark.
	"relative h-full w-full cursor-text select-text overflow-y-auto caret-foreground selection:bg-foreground/15 focus-visible:outline-none",
	"[&_.slate-selection-area]:z-50 [&_.slate-selection-area]:border [&_.slate-selection-area]:border-foreground/20 [&_.slate-selection-area]:bg-foreground/10",
);

export function EditorContainer({
	className,
	ref,
	...props
}: ComponentProps<"div">) {
	const editor = useEditorRef();
	const plateContainerRef = useEditorContainerRef();
	const composedRef = useComposedRef(plateContainerRef, ref);
	useEffect(() => {
		plateContainerRef.current?.setAttribute("data-agentero-editor", "");
		markOnce("notes_editor_ready", { anchor: "open" });
	}, [plateContainerRef]);
	const containerProps: ComponentProps<"div"> = {
		...props,
		id: editor.meta.uid,
		ref: composedRef,
	};

	return (
		<PlateContainer
			className={cn(
				"ignore-click-outside/toolbar",
				editorContainerClassName,
				className,
			)}
			{...containerProps}
		/>
	);
}

const editorClassName = cn(
	"group/editor",
	// Use `overflow-x-clip` rather than `overflow-x-hidden`: per CSS Overflow 3,
	// `overflow-x: hidden` coerces `overflow-y: visible` to `auto`, making the
	// content wrapper look like a vertical scroll container to `findScrollRoot`.
	"relative w-full cursor-text select-text overflow-x-clip whitespace-break-spaces break-words",
	"rounded-md ring-offset-background focus-visible:outline-none",
	"**:data-slate-placeholder:!top-1/2 **:data-slate-placeholder:-translate-y-1/2 placeholder:text-muted-foreground/80 **:data-slate-placeholder:text-muted-foreground/80 **:data-slate-placeholder:opacity-100!",
	"[&_strong]:font-bold",
);

export const Editor = ({
	className,
	ref,
	...props
}: PlateContentProps & { ref?: RefObject<HTMLDivElement | null> }) => (
	<PlateContent
		ref={ref}
		className={cn(editorClassName, className)}
		disableDefaultStyles
		{...props}
	/>
);

Editor.displayName = "Editor";
