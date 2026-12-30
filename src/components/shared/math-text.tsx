/**
 * Render a single-line title/label (or short prose) that may embed TeX math
 * (`$\\pi$`, `\\(...\\)`) or TeX title macros (`360{\\deg}`, `Schr{\\"o}dinger`).
 * Plain strings without math delimiters or TeX macros stay as a text node.
 */
import { Fragment, memo, useMemo } from "react";
import {
	hasTexTitleMacro,
	parseTexTitle,
	type TexTitleSegment,
} from "@/lib/core/plain-title";
import { cn } from "@/lib/core/utils";
import { getKatexHtml } from "@/lib/math/katex-cache";
import { hasTitleMath, parseTitleMath } from "@/lib/math/title-math";

const KATEX_OPTIONS = {
	displayMode: false,
	throwOnError: false,
	errorColor: "#cc0000",
	strict: "ignore" as const,
	trust: false,
	output: "html" as const,
};

function renderInlineMath(tex: string): string {
	try {
		return getKatexHtml(tex, KATEX_OPTIONS);
	} catch {
		// Keep the source visible when KaTeX rejects the expression.
		return tex;
	}
}

function parseDisplaySegments(
	text: string,
	{ tex, prose }: { tex: boolean; prose: boolean },
): TexTitleSegment[] | null {
	if (tex) {
		const parsed = parseTexTitle(text);
		if (parsed.length === 0) return null;
		if (
			parsed.length === 1 &&
			parsed[0]?.kind === "text" &&
			parsed[0].value === text
		) {
			return null;
		}
		return parsed;
	}
	if (!hasTitleMath(text) && !hasTexTitleMacro(text)) return null;
	const expanded: TexTitleSegment[] = [];
	for (const segment of parseTitleMath(text, prose ? "prose" : "title")) {
		if (segment.kind === "math" || !hasTexTitleMacro(segment.value)) {
			expanded.push(segment);
			continue;
		}
		const leading = /^\s+/.exec(segment.value)?.[0] ?? "";
		const trailing = /\s+$/.exec(segment.value)?.[0] ?? "";
		const parsed = parseTexTitle(segment.value);
		if (parsed.length === 0) {
			expanded.push(segment);
			continue;
		}
		if (leading) expanded.push({ kind: "text", value: leading });
		expanded.push(...parsed);
		if (trailing && leading !== segment.value) {
			expanded.push({ kind: "text", value: trailing });
		}
	}
	return expanded;
}

export type MathTextProps = {
	text: string;
	className?: string;
	/** Native tooltip; defaults to raw `text`, and `""` omits the attribute. */
	title?: string;
	/** Treat the full string as LaTeX title source (including `~` spaces). */
	tex?: boolean;
	/** Use prose currency guards when matching `$...$` delimiters. */
	prose?: boolean;
};

export const MathText = memo(function MathText({
	text,
	className,
	title,
	tex = false,
	prose = false,
}: MathTextProps) {
	const htmlTitle = title === "" ? undefined : (title ?? text);
	const content = useMemo(() => {
		const segments = parseDisplaySegments(text, { tex, prose });
		if (!segments) return null;
		return segments.map((segment, index) => {
			const key = `${segment.kind}:${segment.value}:${index}`;
			if (segment.kind === "text") {
				return <Fragment key={key}>{segment.value}</Fragment>;
			}
			if (segment.kind === "code") {
				return (
					<code
						key={key}
						className="rounded-[3px] bg-muted/85 px-1 py-px font-mono text-[0.9em] text-foreground/90"
					>
						{segment.value}
					</code>
				);
			}
			const html = renderInlineMath(segment.value);
			return (
				<span
					key={key}
					className="math-text__tex"
					// KaTeX HTML from local TeX with trust:false — not user HTML.
					// biome-ignore lint/security/noDangerouslySetInnerHtml: KaTeX renderToString
					dangerouslySetInnerHTML={{ __html: html }}
				/>
			);
		});
	}, [prose, tex, text]);

	if (!content) {
		return (
			<span className={className} title={htmlTitle}>
				{text}
			</span>
		);
	}

	return (
		<span
			className={cn(
				// Keep KaTeX on the title's font size / line box so truncate works.
				"[&_.katex]:text-[1em] [&_.katex]:leading-none [&_.katex-html]:inline",
				className,
			)}
			title={htmlTitle}
		>
			{content}
		</span>
	);
});
