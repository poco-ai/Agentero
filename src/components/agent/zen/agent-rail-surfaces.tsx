/**
 * Pinned virtual surfaces below the new-conversation button.
 *
 * The Agent window replaces the reading rail, so the file tree's always-on
 * surfaces (广场 → CCF 截稿) would otherwise be out of reach while a
 * conversation is open. These rows mirror those virtual nodes as shortcuts and
 * open them as tabs in the Agent workspace itself, so the conversation keeps
 * running and is still on screen next to the panel. Rows borrow the file
 * tree's inset and icon box, so they line up with the vault groups below
 * instead of floating on their own grid.
 */

import { useTranslation } from "react-i18next";
import { PLAZA_SOURCE_ICONS } from "@/components/plaza/source-icons";
import {
	FILE_TREE_ROW_STATE,
	TREE_ROW_INSET_PX,
} from "@/components/sidebar/tree-row-styles";
import { useSettings } from "@/hooks/use-app-stores";
import { agentDock } from "@/lib/agent/agent-dock-registry";
import { cn } from "@/lib/core/utils";
import { plazaSourceForPath } from "@/lib/plaza";
import { closeAgentWindow } from "@/lib/workspace/agent/agent-window";
import { agentRailSurfaces } from "@/lib/workspace/agent-rail-surfaces";
import { openPlazaSource } from "@/lib/workspace/navigation";

/**
 * Open the surface as a tab in the Agent dock. Before the dock has registered
 * (Agent workspace still mounting) fall back to the workspace tab so the click
 * is never a no-op.
 */
function openSurfaceTab(path: string): void {
	const dock = agentDock();
	if (dock) {
		dock.openSurface(path);
		return;
	}
	const source = plazaSourceForPath(path);
	if (!source) return;
	closeAgentWindow();
	openPlazaSource(source);
}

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
						onClick={() => openSurfaceTab(surface.path)}
						style={{ paddingLeft: TREE_ROW_INSET_PX }}
						className={cn(
							"apple-press flex h-7 w-full min-w-0 items-center gap-1 rounded-md pr-2 text-xs",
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
