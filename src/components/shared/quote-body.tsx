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
		const parts = quoteMathSegments(text, { source }).map((segment) => {
			if (segment.kind === "text") {
				return { text: segment.value, html: null, display: false };
			}
			const { source, display } = segment;
			const html = quoteMathHtml(segment.tex, display);
			// KaTeX refused it: show what was quoted.
			return { text: source, html, display: display && html !== null };
		});
		return parts.map(({ text, html, display }, index) => {
			const key = `${html === null ? "text" : "math"}:${index}`;
			if (html === null) {
				// `$$` blocks bring their own spacing. The breaks around them do not
				// need another blank line.
				let value = text;
				if (parts[index - 1]?.display) value = value.trimStart();
				if (parts[index + 1]?.display) value = value.trimEnd();
				return <Fragment key={key}>{value}</Fragment>;
			}
			return (
				<span
					key={key}
					className={
						display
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
