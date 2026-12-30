import { type ComponentProps, useCallback, useEffect } from "react";
import { useAgentSessionStoreApi } from "@/hooks/use-agent-scope";
import {
	type AgentSessionStoreApi,
	agentSessionStore,
} from "@/lib/agent/agent-session-store";
import { closeSelectionSource } from "@/lib/agent/selection-chat-store";
import type { SelectionInput } from "@/lib/agent/selection-store";

export type SelectionSource = Pick<
	SelectionInput,
	| "sourcePath"
	| "origin"
	| "sourceTitle"
	| "sourceUrl"
	| "surface"
	| "messageId"
>;

/** Use with an existing editor/message root that cannot add a wrapper. */
export function useSelectionSource(sourcePath: string | null | undefined) {
	useEffect(
		() => () => {
			if (sourcePath) closeSelectionSource(sourcePath);
		},
		[sourcePath],
	);
}

// The window has one selection toolbar, but every transcript owns its own
// session store. Look up the source of the gesture, even in an unfocused split.
const transcripts = new WeakMap<Element, AgentSessionStoreApi>();

export function useSelectionTranscript() {
	const store = useAgentSessionStoreApi();
	return useCallback(
		(element: HTMLDivElement | null) => {
			if (!element) return;
			transcripts.set(element, store);
			return () => {
				transcripts.delete(element);
			};
		},
		[store],
	);
}

export function selectionTranscriptState(source: HTMLElement) {
	const root = source.closest("[data-selection-transcript]");
	return ((root && transcripts.get(root)) || agentSessionStore).getState();
}

/** Opt a content region into the window's selection host. Controls remain native. */
export function selectionSurfaceProps(
	source: SelectionSource,
	autoCopy = false,
) {
	return {
		"data-selection-chat-source": source.sourcePath,
		"data-selection-chat-origin": source.origin,
		"data-selection-chat-title": source.sourceTitle,
		"data-selection-chat-url": source.sourceUrl,
		"data-selection-chat-surface": source.surface,
		"data-selection-chat-message": source.messageId,
		"data-selection-auto-copy": autoCopy ? "true" : undefined,
	};
}

/** Use the props helper on an existing editor root; use this component for prose. */
export function SelectionSurface({
	source,
	autoCopy = false,
	...props
}: ComponentProps<"div"> & { source: SelectionSource; autoCopy?: boolean }) {
	useSelectionSource(source.sourcePath);
	return <div {...props} {...selectionSurfaceProps(source, autoCopy)} />;
}
