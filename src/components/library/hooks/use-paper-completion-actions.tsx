import { Languages, NotebookPen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import type { SelectionPillAction } from "@/components/shared/selection-pill";
import { paperResources } from "@/lib/paper/resources";
import type { PaperLibraryRow } from "@/lib/paper/types";
import {
	type CompletionKind,
	completePaperResources,
	readingCommand,
	translationCommand,
} from "@/lib/workspace/papers/resources";

export function usePaperCompletionActions(
	papers: readonly PaperLibraryRow[],
	onStarted?: () => void,
): SelectionPillAction[] {
	const { t } = useTranslation("sidebar");
	const translation = useStore(paperResources, ({ rows }) =>
		translationCommand(papers, rows),
	);
	const read = useStore(paperResources, ({ rows }) =>
		readingCommand(papers, rows),
	);
	if (!papers.some((paper) => paper.path && paper.type !== "html")) return [];
	function start(kind: CompletionKind) {
		void completePaperResources(kind, papers);
		onStarted?.();
	}
	return [
		{
			id: "translate",
			label: t(`resources.action.${translation ?? "translate"}`),
			icon: <Languages className="size-3.5" />,
			disabled: !translation,
			onSelect: () => {
				if (translation)
					start(translation === "retranslate" ? "retranslate" : "translation");
			},
		},
		{
			id: "read",
			label: t(
				read === "reread" ? "resources.action.reread" : "resources.action.read",
			),
			icon: <NotebookPen className="size-3.5" />,
			disabled: !read,
			onSelect: () => {
				if (read) start(read);
			},
		},
	];
}
