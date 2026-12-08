/**
 * Windowed rendering for long agent transcripts. Rows are conversation turns
 * whose height spans tens to tens of thousands of pixels (Streamdown with
 * katex / shiki / mermaid), so mounting every row in a large history
 * dominates memory even with row-level memoization.
 */
import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo } from "react";
import { useConversationViewport } from "@/components/agent/conversation";
import type { ChatLine } from "@/lib/agent/chat-state";
import { useUiScale } from "@/lib/settings";

/** Even short messages benefit from windowing once the history gets long. */
export const VIRTUALIZE_MIN_LINES = 80;

const OVERSCAN = 3;

// A reply finishing, failing or being cancelled must not replace the scroll
// layout under a reader. Ignore trailing status rows and the latest reply's
// text until the next turn begins.
function needsWindowing(lines: ChatLine[]): boolean {
	let count = lines.length;
	while (count > 0) {
		const kind = lines[count - 1].kind;
		if (kind !== "system" && kind !== "error") break;
		count--;
	}
	if (count >= VIRTUALIZE_MIN_LINES) return true;
	if (count <= 2 * OVERSCAN + 1) return false;
	let characters = 0;
	for (let index = 0; index < count - 1; index++) {
		const line = lines[index];
		if (line.kind !== "agent" || line.streaming) continue;
		for (const part of line.parts) {
			if (part.type === "text") characters += part.text.length;
			if (characters >= 24_000) return true;
		}
	}
	return false;
}

/**
 * Same key the plain map path uses as React key. Agent lines embed the tab id
 * because history line ids can collide across sessions (e.g. Codex threads).
 */
export function transcriptLineKey(line: ChatLine, activeTabId: string): string {
	return line.kind === "agent" ? `${activeTabId}:${line.id}` : line.id;
}

/** Rough per-kind first-paint estimates to reduce initial measurement jitter. */
const ESTIMATE_BY_KIND: Record<ChatLine["kind"], number> = {
	user: 80,
	agent: 160,
	error: 48,
	system: 32,
};

export function useTranscriptVirtualizer({
	lines,
	activeTabId,
	forceVirtualize = false,
}: {
	lines: ChatLine[];
	activeTabId: string;
	/** Storybook / tests: virtualize even with few lines. */
	forceVirtualize?: boolean;
}): {
	rowVirtualizer: Virtualizer<HTMLDivElement, Element>;
	virtualized: boolean;
	lineKeys: string[];
} {
	// Share the upstream scroller viewport; virtualization owns row measurement.
	const scrollRef = useConversationViewport();
	const uiScale = useUiScale();
	const virtualized = forceVirtualize || needsWindowing(lines);

	const lineKeys = useMemo(
		() => lines.map((line) => transcriptLineKey(line, activeTabId)),
		[lines, activeTabId],
	);

	const estimateSize = useCallback(
		(index: number) =>
			Math.round(ESTIMATE_BY_KIND[lines[index]?.kind ?? "system"] * uiScale),
		[lines, uiScale],
	);

	const rowVirtualizer = useVirtualizer({
		count: virtualized ? lines.length : 0,
		getScrollElement: () => scrollRef.current,
		estimateSize,
		overscan: OVERSCAN,
		getItemKey: (index) => lineKeys[index] ?? index,
	});

	// Only remeasure on scale changes: measure() clears the whole keyed size
	// cache, and rows that stay mounted (streaming updates to the last line,
	// truncating a resend) would be stranded on estimates until they resize.
	// Mount-time ref measurement plus per-row ResizeObservers already cover
	// line set changes; a uiScale change reflows every row, so the cleared
	// cache is repopulated immediately.
	// biome-ignore lint/correctness/useExhaustiveDependencies: intentional remeasure trigger
	useEffect(() => {
		rowVirtualizer.measure();
	}, [uiScale, rowVirtualizer]);

	return { rowVirtualizer, virtualized, lineKeys };
}
