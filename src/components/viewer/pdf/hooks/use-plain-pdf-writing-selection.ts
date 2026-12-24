import type { useSelection } from "@embedpdf/react/selection";
import type { useStage } from "@embedpdf/react/stage";
import { type RefObject, useEffect } from "react";
import { useWritingSelectionGroup } from "@/components/writing/writing-selection-group";
import {
	closeSelectionSource,
	dismissSelectionChat,
	openSelectionChat,
	selectionChatStore,
} from "@/lib/agent/selection-chat-store";
import { basenameOf } from "@/lib/core/path";

export function usePlainPdfWritingSelection({
	enabled,
	path,
	host,
	stage,
	selection,
}: {
	enabled: boolean;
	path?: string | null;
	host: RefObject<HTMLDivElement | null>;
	stage: ReturnType<typeof useStage>;
	selection: ReturnType<typeof useSelection>;
}) {
	const group = useWritingSelectionGroup();

	useEffect(() => {
		if (!enabled || !path) return;

		let ownedId: string | undefined;
		let pending: AbortController | undefined;
		const cancel = () => {
			pending?.abort();
			if (
				ownedId &&
				selectionChatStore.getState().draft?.selection.id === ownedId
			)
				dismissSelectionChat();
			ownedId = undefined;
		};

		const offCommit = selection.onCommitted(({ range }) => {
			cancel();
			if (!selection.canCopy()) return;

			group?.announce("pdf");
			const request = new AbortController();
			pending = request;
			void selection
				.readTextInRange(range, { signal: request.signal })
				.then((text) => {
					if (request.signal.aborted || !text.trim()) return;
					const anchor = selection.getAnchor();
					const viewport = host.current?.getBoundingClientRect();
					if (!anchor || !viewport) return;
					const box = stage.pageRectToViewport(anchor.page, anchor.bounds);
					const pageIndex = stage.getPageBox(anchor.page)?.pageIndex;
					if (!box || pageIndex == null) return;

					const left = viewport.left + box.x;
					const top = viewport.top + box.y;
					const previous = selectionChatStore.getState().draft;
					openSelectionChat(
						{
							text,
							sourcePath: path,
							sourceTitle: basenameOf(path),
							origin: "pdf",
							page: pageIndex + 1,
						},
						{
							x: left + box.width / 2,
							y: top,
							selectionBounds: {
								left,
								top,
								right: left + box.width,
								bottom: top + box.height,
							},
						},
						{ toolbar: "writing", copyText: text },
					);
					const draft = selectionChatStore.getState().draft;
					if (draft !== previous) ownedId = draft?.selection.id;
				})
				.catch(() => undefined);
		});
		const offClear = selection.onCleared(cancel);
		const offCamera = stage.onCameraChanged(cancel);
		const offGroup = group?.subscribe((origin) => {
			if (origin === "source") selection.clear();
		});
		const abortPending = () => pending?.abort();
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") abortPending();
		};
		document.addEventListener("pointerdown", abortPending, true);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("pointerdown", abortPending, true);
			document.removeEventListener("keydown", onKeyDown, true);
			offCommit();
			offClear();
			offCamera();
			offGroup?.();
			cancel();
			closeSelectionSource(path);
		};
	}, [enabled, group, host, path, selection, stage]);
}
