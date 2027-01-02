import * as React from "react";

import type { loadHighlighter } from "@/components/shared/highlighter";

export function useHighlightedCode(value: string, language: string) {
	// A trailing newline would render as an extra empty line.
	const code = value.endsWith("\n") ? value.slice(0, -1) : value;
	const [loaded, setLoaded] = React.useState<{
		language: string;
		highlighter: Awaited<ReturnType<typeof loadHighlighter>>;
	} | null>(null);
	const highlighter = loaded?.language === language ? loaded.highlighter : null;
	const mermaidLines = React.useMemo(() => {
		if (language !== "mermaid" || !highlighter) return null;

		// Shiki's Mermaid grammar is embedded in Markdown and only enters its
		// Mermaid state after seeing a fenced block. The renderer already owns
		// the fence, so add it only for tokenization and remove those two lines
		// from the rendered result.
		const fenced = `\`\`\`mermaid\n${code}\n\`\`\``;
		return highlighter.highlight(fenced).lines.slice(1, -1);
	}, [code, highlighter, language]);

	React.useEffect(() => {
		let cancelled = false;

		import("@/components/shared/highlighter")
			.then((module) => module.loadHighlighter(language))
			.then((next) => {
				if (!cancelled) {
					setLoaded({ language, highlighter: next });
				}
			})
			.catch(() => {});

		return () => {
			cancelled = true;
		};
	}, [language]);

	// The complete lines, highlighted. While the code streams, only the new
	// lines are tokenized, starting from the grammar state of the last one.
	const [done, setDone] = React.useState<{
		highlighter: typeof highlighter;
		text: string;
		lines: React.ReactNode[];
		state?: Parameters<NonNullable<typeof highlighter>["highlight"]>[1];
	}>({ highlighter: null, text: "", lines: [] });

	let next = done;

	if (next.highlighter !== highlighter || !code.startsWith(next.text)) {
		next = { highlighter, text: "", lines: [] };
	}

	const end = code.lastIndexOf("\n") + 1;

	if (highlighter && end > next.text.length) {
		const result = highlighter.highlight(
			code.slice(next.text.length, end - 1),
			next.state,
		);

		next = {
			highlighter,
			text: code.slice(0, end),
			lines: [...next.lines, ...result.lines],
			state: result.state,
		};
	}

	if (next !== done) {
		setDone(next);
	}

	// The last line is still being written, so it is tokenized on every render.
	const tail = code.slice(end);

	return React.useMemo(() => {
		if (mermaidLines) return mermaidLines;
		if (language === "mermaid") return code.split("\n");
		if (!highlighter) {
			return code.split("\n");
		}

		return [...next.lines, highlighter.highlight(tail, next.state).lines[0]];
	}, [code, highlighter, language, mermaidLines, next, tail]);
}
