/** biome-ignore-all lint/suspicious/noArrayIndexKey: code lines and tokens are stateless and identified by their source position. */
"use client";

import type { ComponentProps, HTMLAttributes } from "react";
import {
	CodeBlockActions,
	CodeBlockCopyButton,
	CodeBlockLine,
	CodeBlockContent as CodeBlockPre,
	CodeBlock as CodeBlockRoot,
} from "@/components/ui/code-block";
import { useHighlightedCode } from "@/hooks/use-highlighted-code";
import { cn } from "@/lib/core/utils";

export function CodeBlockContent({
	code,
	language,
	showLineNumbers = false,
	compact = false,
	wrap = false,
	className,
}: {
	code: string;
	language: string;
	showLineNumbers?: boolean;
	compact?: boolean;
	wrap?: boolean;
	className?: string;
}) {
	const lines = useHighlightedCode(code, language);
	return (
		<CodeBlockPre
			lineNumbers={showLineNumbers}
			wrap={wrap}
			className={cn(
				"m-0",
				compact && "min-w-0 flex-1 px-3 py-2 text-xs",
				className,
			)}
		>
			{lines.map((line, index) => (
				<CodeBlockLine key={`line-${index}`}>{line}</CodeBlockLine>
			))}
		</CodeBlockPre>
	);
}

/** Show the original payload, even when it is too large to tokenize. */
export function CodeBlock({
	code,
	language,
	...props
}: HTMLAttributes<HTMLDivElement> & {
	code: string;
	language: string;
}) {
	return (
		<CodeBlockRoot size="sm" {...props}>
			<CodeBlockActions>
				<CodeBlockCopyButton value={code} />
			</CodeBlockActions>
			{code.length > 32_768 ? (
				<CodeBlockPre wrap className="max-h-80">
					{code}
				</CodeBlockPre>
			) : (
				<CodeBlockContent
					wrap
					className="max-h-80"
					code={code}
					language={language}
				/>
			)}
		</CodeBlockRoot>
	);
}

export type CompactCodeBlockProps = Omit<
	HTMLAttributes<HTMLDivElement>,
	"children"
> & {
	code: string;
	language: string;
	wrap?: boolean;
	copyButtonProps?: Omit<
		ComponentProps<typeof CodeBlockCopyButton>,
		"children" | "value"
	>;
};

export function CompactCodeBlock({
	code,
	language,
	className,
	wrap,
	copyButtonProps,
	...props
}: CompactCodeBlockProps) {
	return (
		<CodeBlockRoot
			size="sm"
			className={cn("flex-row items-stretch", className)}
			{...props}
		>
			<CodeBlockContent code={code} language={language} compact wrap={wrap} />
			<CodeBlockActions className="static! m-0! items-center border-l bg-muted/30 px-0.5 opacity-100!">
				<CodeBlockCopyButton value={code} {...copyButtonProps} />
			</CodeBlockActions>
		</CodeBlockRoot>
	);
}
