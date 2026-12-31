import { LocateFixed } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useAgentSessionStoreApi } from "@/hooks/use-agent-scope";
import { selectionLineLabel } from "@/lib/agent/selection-line-label";
import type { SelectionContext } from "@/lib/agent/selection-store";
import { cn } from "@/lib/core/utils";
import { navigateToSelection } from "@/lib/workspace/agent/selection-navigation";
export function SelectionSourceButton({
	selection,
	className,
}: {
	selection: SelectionContext;
	className?: string;
}) {
	const { t } = useTranslation("viewer");
	const { t: tAgent } = useTranslation("agent");
	const store = useAgentSessionStoreApi();
	const pathBase =
		selection.origin === "chat"
			? t("selection.chatSource")
			: selection.sourceTitle || selection.sourcePath;
	const pathLabel = selectionLineLabel(tAgent, selection, pathBase) ?? pathBase;
	return (
		<button
			type="button"
			className={cn(
				"mb-2 flex max-w-full items-center gap-1 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
				className,
			)}
			title={t("selection.locateSource")}
			onClick={(event) => void navigateToSelection(selection, store, event)}
		>
			<LocateFixed className="size-3.5 shrink-0" />
			<span className="truncate">
				{pathLabel}
				{selection.page
					? ` · ${t("selection.sourcePage", { page: selection.page })}`
					: ""}
			</span>
		</button>
	);
}
