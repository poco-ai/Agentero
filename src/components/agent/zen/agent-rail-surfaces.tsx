/**
 * Pinned virtual surfaces above the new-conversation button.
 *
 * The Agent window replaces the reading rail, so the file tree's always-on
 * surfaces (广场 → CCF 截稿) would otherwise be out of reach while a
 * conversation is open. These rows mirror those virtual nodes as shortcuts.
 * Opening one drops back to the workspace first — the same hand-off the quick
 * open uses — so the tab lands in a visible document dock instead of the one
 * hidden behind Agent mode. The conversation keeps running and is back when
 * Agent mode reopens.
 */

import { useTranslation } from "react-i18next";
import { PLAZA_SOURCE_ICONS } from "@/components/plaza/source-icons";
import { FILE_TREE_ROW_STATE } from "@/components/sidebar/tree-row-styles";
import { useSettings } from "@/hooks/use-app-stores";
import { closeAgentWindow } from "@/lib/agent/agent-window";
import { cn } from "@/lib/core/utils";
import { agentRailSurfaces } from "@/lib/workspace/agent-rail-surfaces";

export function AgentRailSurfaces({ className }: { className?: string }) {
	const { t } = useTranslation("agent");
	const plazaEnabled = useSettings((s) => s.plazaEnabled);
	const surfaces = agentRailSurfaces({ plazaEnabled });
	if (!surfaces.length) return null;

	return (
		<nav
			aria-label={t("zen.surfaces")}
			className={cn("flex flex-col", className)}
		>
			{surfaces.map((surface) => {
				const Icon = PLAZA_SOURCE_ICONS[surface.icon];
				return (
					<button
						key={surface.id}
						type="button"
						onClick={() => {
							closeAgentWindow();
							surface.open();
						}}
						className={cn(
							"apple-press flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-2.5 text-xs",
							FILE_TREE_ROW_STATE,
						)}
					>
						<Icon className="size-4 shrink-0" aria-hidden />
						<span className="min-w-0 flex-1 truncate text-left">
							{surface.label}
						</span>
					</button>
				);
			})}
		</nav>
	);
}
