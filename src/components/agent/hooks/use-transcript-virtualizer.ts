/**
 * Windowed rendering for long agent transcripts. Rows are conversation turns
 * whose height spans tens to tens of thousands of pixels (Streamdown with
 * katex / shiki / mermaid), so mounting every row in a large history
 * dominates memory even with row-level memoization.
 */
import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useConversationViewport } from "@/components/agent/conversation";
import { useUiScale } from "@/hooks/use-ui-scale";
import type { ChatLine } from "@/lib/agent/chat-state";

/** Below this many turns the plain map path stays cheaper than virtualizing. */
export const VIRTUALIZE_MIN_LINES = 24;

/**
 * Even short conversations can carry tens of thousands of KaTeX/Markdown DOM
 * nodes (e.g. 15 math-heavy turns ≈ 9,000 nodes). Virtualize once a chat has
 * at least this many turns and exceeds the content weight budget.
 */
export const VIRTUALIZE_MIN_HEAVY_LINES = 6;
export const VIRTUALIZE_HEAVY_WEIGHT_BUDGET = 6_000;

/** Approximate DOM weight of a transcript (characters + extra cost per math delimiter). */
export function estimateTranscriptWeight(lines: readonly ChatLine[]): number {
	let weight = 0;
	for (const line of lines) {
		if (line.kind === "agent") {
			// A growing reply must not switch scroll strategies mid-stream.
			if (line.streaming) continue;
			for (const part of line.parts) {
				if (part.type === "text" || part.type === "reasoning") {
					weight += part.text.length;
					for (let i = 0; i < part.text.length; i += 1) {
						if (part.text.charCodeAt(i) === 36) weight += 80;
					}
				} else if (part.type === "tool") {
					weight += 240;
				}
				if (weight >= VIRTUALIZE_HEAVY_WEIGHT_BUDGET) return weight;
			}
		} else {
			weight += line.text.length;
		}
		if (weight >= VIRTUALIZE_HEAVY_WEIGHT_BUDGET) return weight;
	}
	return weight;
}

const OVERSCAN = 2;

// Ignore trailing status rows so finishing, failing or cancelling a reply does
// not replace the scroll layout under a reader.
function needsWindowing(lines: ChatLine[], historyLength: number): boolean {
	let count = historyLength;
	while (count > 0) {
		const kind = lines[count - 1].kind;
		if (kind !== "system" && kind !== "error") break;
		count--;
	}
	// Reserve a question and answer for the live turn. Its response must not
	// change the strategy chosen when the question was submitted.
	if (count + (historyLength < lines.length ? 2 : 0) >= VIRTUALIZE_MIN_LINES)
		return true;
	if (count < VIRTUALIZE_MIN_HEAVY_LINES) return false;
	return (
		estimateTranscriptWeight(lines.slice(0, count)) >=
		VIRTUALIZE_HEAVY_WEIGHT_BUDGET
	);
}

/**
 * Same key the plain map path uses as React key. Agent lines embed the transcript id
 * because history line ids can collide across sessions (e.g. Codex threads).
 */
export function transcriptLineKey(
	line: ChatLine,
	transcriptId: string,
): string {
	return line.kind === "agent" ? `${transcriptId}:${line.id}` : line.id;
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
	transcriptId,
	forceVirtualize = false,
	historyLength = lines.length,
}: {
	lines: ChatLine[];
	transcriptId: string;
	/** Storybook / tests: virtualize even with few lines. */
	forceVirtualize?: boolean;
	/** Keep the latest user turn directly inside the shadcn scroller. */
	historyLength?: number;
}): {
	rowVirtualizer: Virtualizer<HTMLDivElement, Element>;
	virtualized: boolean;
	lineKeys: string[];
} {
	// Share the upstream scroller viewport; virtualization owns row measurement.
	const scrollRef = useConversationViewport();
	const uiScale = useUiScale();
	// Let the scroller observe the appended question before collapsing previous
	// rows into the history canvas. Shrinking the list first loses the anchor.
	const target =
		historyLength && (forceVirtualize || needsWindowing(lines, historyLength))
			? historyLength
			: 0;
	const [history, setHistory] = useState(() => ({
		count: target,
		heights: new Map<string, number>(),
		scale: uiScale,
	}));
	useEffect(() => {
		if (history.count === target) return;
		const frame = requestAnimationFrame(() => {
			// Seed only the rows crossing into the virtual list. Replacing a long
			// answer with a fixed estimate would briefly clamp scrollTop to the
			// wrong end of the viewport, even with a stable last-anchor.
			const heights = new Map<string, number>();
			const rows = scrollRef.current?.querySelectorAll<HTMLElement>(
				"[data-transcript-index]",
			);
			for (const row of rows ?? []) {
				const { messageId, transcriptIndex } = row.dataset;
				if (messageId && Number(transcriptIndex) < target) {
					heights.set(messageId, row.getBoundingClientRect().height);
				}
			}
			setHistory({ count: target, heights, scale: uiScale });
		});
		return () => cancelAnimationFrame(frame);
	}, [history.count, target, scrollRef, uiScale]);
	const count =
		historyLength === lines.length ? target : Math.min(target, history.count);
	const virtualized = count > 0;

	const lineKeys = useMemo(
		() => lines.map((line) => transcriptLineKey(line, transcriptId)),
		[lines, transcriptId],
	);

	const estimateSize = useCallback(
		(index: number) =>
			(history.scale === uiScale && history.heights.get(lineKeys[index])) ||
			Math.round(ESTIMATE_BY_KIND[lines[index]?.kind ?? "system"] * uiScale),
		[history, lineKeys, lines, uiScale],
	);

	const rowVirtualizer = useVirtualizer({
		count,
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
