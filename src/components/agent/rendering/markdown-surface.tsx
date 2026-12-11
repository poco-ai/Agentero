"use client";

import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { createMathPlugin } from "@streamdown/math";
import type { ComponentProps } from "react";
import { memo, useMemo } from "react";
import {
	type AllowedTags,
	defaultRemarkPlugins,
	type ExtraProps,
	type PluginConfig,
	Streamdown,
} from "streamdown";
import { MathCopy } from "@/components/markdown/math-copy";
import { cn } from "@/lib/core/utils";
import { remarkHighlightToHtml } from "@/lib/markdown/highlight-to-html";
import { AgentCitationLink } from "./agent-citation-link";
import { useOpenUiSource } from "./openui/source-context";
import { PlainCodeBlock } from "./plain-code-block";
import { PlainTable } from "./plain-table";

export type MarkdownSurfaceProps = ComponentProps<typeof Streamdown>;

const linkSafety = { enabled: false };
const streamdownMath = createMathPlugin({ singleDollarTextMath: true });
const streamdownPlugins: PluginConfig = {
	cjk,
	code,
	math: streamdownMath,
};

/**
 * Passing `remarkPlugins` replaces Streamdown's defaults, so keep gfm and
 * codeMeta ahead of the highlight transformer. Streamdown still appends the
 * CJK/math remark plugins from `streamdownPlugins` afterwards.
 */
const streamdownRemarkPlugins = [
	...Object.values(defaultRemarkPlugins),
	remarkHighlightToHtml,
];

/**
 * Models write `<u>` / `<mark>` inline HTML, but Streamdown's sanitize schema
 * has neither tag, so the default pipeline strips the tags and leaves bare text
 * (#1168). A non-empty `allowedTags` widens that schema and keeps the
 * raw → sanitize → harden pipeline, so allow the two presentational tags (the
 * default schema already covers sub/sup/kbd) and keep everything else
 * sanitized.
 */
const streamdownAllowedTags: AllowedTags = { u: [], mark: [] };

function MathSpan({
	node: _node,
	...props
}: ComponentProps<"span"> & ExtraProps) {
	const span = <span {...props} />;
	return props.className?.split(/\s+/).includes("katex") ? (
		<MathCopy>{span}</MathCopy>
	) : (
		span
	);
}

// Streamdown compares each renderer by identity when reusing completed blocks.
// Read navigation from context so an existing citation always opens in the current session.
function CitationLink(props: ComponentProps<"a"> & ExtraProps) {
	return <AgentCitationLink {...props} onOpenSource={useOpenUiSource()} />;
}

const defaultComponents = {
	span: MathSpan,
	a: CitationLink,
	code: PlainCodeBlock,
	table: PlainTable,
};

/**
 * Shared Streamdown surface for chat replies and Markdown inside OpenUI Text.
 * Callers prepare the source (citations, math normalization) before rendering;
 * this component only owns the plugin/code/table wiring. `==highlight==` is
 * rewritten to `<mark>` by the shared remark transformer, and `<u>` / `<mark>`
 * in model output render through the sanitized raw-HTML pipeline. Mermaid is
 * intercepted by `MessageResponse`'s code component because `components.code`
 * replaces Streamdown's built-in renderer (and therefore its `renderers` hook).
 */
export const MarkdownSurface = memo(
	({
		className,
		children,
		components,
		allowedTags,
		...props
	}: MarkdownSurfaceProps) => {
		const renderers = useMemo(
			() =>
				components
					? { ...defaultComponents, ...components }
					: defaultComponents,
			[components],
		);
		const mergedAllowedTags = useMemo<AllowedTags>(
			() =>
				allowedTags
					? { ...streamdownAllowedTags, ...allowedTags }
					: streamdownAllowedTags,
			[allowedTags],
		);
		return (
			<Streamdown
				mode={props.isAnimating ? "streaming" : "static"}
				className={cn(
					"w-full min-w-0 select-text text-base leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
					className,
				)}
				components={renderers}
				linkSafety={linkSafety}
				plugins={streamdownPlugins}
				allowedTags={mergedAllowedTags}
				remarkPlugins={streamdownRemarkPlugins}
				{...props}
			>
				{children}
			</Streamdown>
		);
	},
);

MarkdownSurface.displayName = "MarkdownSurface";
