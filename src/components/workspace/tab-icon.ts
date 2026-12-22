/**
 * Prefix icon for a panel tab. Reuses the file-tree / context-chip glyphs
 * (`contextPathIcon`) so a document type reads the same in a tab strip as it
 * does in the tree, and adds the panel kinds the tree has no row for.
 */

import {
	Bot,
	FileCode2,
	FileType2,
	FlaskConical,
	FolderOpen,
	Globe,
	Languages,
	Library,
	type LucideIcon,
	Plus,
	Share2,
	Sparkles,
	SquareTerminal,
	Trash2,
} from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { contextPathIcon } from "@/components/agent/path-icon";
import { SwarmHiveIcon } from "@/components/agent/swarm/swarm-primitives";
import { PLAZA_SOURCE_ICONS } from "@/components/plaza/source-icons";
import { plazaSourceForPath } from "@/lib/plaza";
import type { SidebarPanelTarget } from "@/lib/workspace/sidebar-tabs";
import type { DocTab } from "@/lib/workspace/tabs/types";

export type TabIcon = LucideIcon | ComponentType<SVGProps<SVGSVGElement>>;

/** Icon for a main-workspace document panel. */
export function workspaceTabIcon(tab: DocTab): TabIcon {
	switch (tab.kind) {
		case "library":
			return Library;
		case "trash":
			return Trash2;
		case "zen":
			return Sparkles;
		case "agent":
			return Bot;
		case "experiments":
			return FlaskConical;
		case "plaza":
			return plazaIconForPath(tab.path);
		case "paper":
			if (tab.pane === "translation") return Languages;
			return tab.mode === "html" ? FileCode2 : FileType2;
		default:
			return contextPathIcon(tab.path);
	}
}

/** Icon for a right-rail panel. */
export function sidebarTabIcon(target: SidebarPanelTarget): TabIcon {
	switch (target.kind) {
		case "agent":
			return Bot;
		case "browser":
			return Globe;
		case "files":
			return FolderOpen;
		case "graph":
			return Share2;
		case "launcher":
			return Plus;
		case "terminal":
			return SquareTerminal;
		case "swarm":
			return SwarmHiveIcon;
		case "pdf":
			return target.pane === "translation" ? Languages : FileType2;
		default:
			return contextPathIcon(target.vaultRelPath);
	}
}

function plazaIconForPath(path: string): TabIcon {
	const source = plazaSourceForPath(path);
	return source ? PLAZA_SOURCE_ICONS[source.icon] : Globe;
}
