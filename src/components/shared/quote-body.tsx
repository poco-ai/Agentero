/** A quoted passage in full: verbatim text, with its math typeset. */
import { Fragment, memo, useEffect, useMemo } from "react";
import { cn } from "@/lib/core/utils";
import { installRenderedMathCopy } from "@/lib/markdown/rendered-math-copy";
import { quoteMathHtml, quoteMathSegments } from "@/lib/math/quote-math";

export const QuoteBody = memo(function QuoteBody({
	text,
	source = false,
	className,
}: {
	text: string;
	/** Quote of source code: only a lone formula is typeset. */
	source?: boolean;
	className?: string;
}) {
	useEffect(installRenderedMathCopy, []);
	const content = useMemo(() => {
		const segments = quoteMathSegments(text, { source });
		return segments.map((segment, index) => {
			const key = `${segment.kind}:${index}`;
			if (segment.kind === "text") {
				// `$$` blocks bring their own spacing. The breaks around them do not
				// need another blank line.
				let value = segment.value;
				if (isDisplay(segments[index - 1])) value = value.trimStart();
				if (isDisplay(segments[index + 1])) value = value.trimEnd();
				return <Fragment key={key}>{value}</Fragment>;
			}
			const html = quoteMathHtml(segment.tex, segment.display);
			if (html === null) return <Fragment key={key}>{segment.tex}</Fragment>;
			return (
				<span
					key={key}
					className={
						segment.display
							? "agentero-scroll-both agentero-scroll-x-only my-2 block max-w-full overflow-x-auto overflow-y-hidden py-1 whitespace-normal first:mt-0 last:mb-0 [&_.katex-display]:my-0 [&_.katex-display]:min-w-max"
							: "whitespace-normal"
					}
					// biome-ignore lint/security/noDangerouslySetInnerHtml: only KaTeX output with trust disabled
					dangerouslySetInnerHTML={{ __html: html }}
				/>
			);
		});
	}, [text, source]);
	return (
		<div
			data-markdown-copy
			className={cn("whitespace-pre-wrap break-words", className)}
		>
			{content}
		</div>
	);
});

function isDisplay(
	segment: ReturnType<typeof quoteMathSegments>[number] | undefined,
): boolean {
	return segment?.kind === "math" && segment.display;
}
