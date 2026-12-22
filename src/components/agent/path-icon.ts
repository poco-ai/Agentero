import {
	BookMarked,
	FileCode2,
	FileImage,
	FileJson,
	FileText,
	FileType2,
	Folder,
	type LucideIcon,
	Rss,
	ScrollText,
	Sigma,
	Table,
	Telescope,
} from "lucide-react";
import {
	type ContextPathIconOptions,
	contextPathIconName,
} from "@/lib/agent/context-path-icon";
import type { ContextPathIconName } from "@/lib/agent/context-path-icon-nodes";

const CONTEXT_PATH_ICONS: Record<ContextPathIconName, LucideIcon> = {
	"book-marked": BookMarked,
	"file-code-2": FileCode2,
	"file-image": FileImage,
	"file-json": FileJson,
	"file-text": FileText,
	"file-type-2": FileType2,
	folder: Folder,
	rss: Rss,
	"scroll-text": ScrollText,
	sigma: Sigma,
	table: Table,
	telescope: Telescope,
};

/**
 * Lucide icon for a Vault context chip / mention row.
 * Paper folders → ScrollText (same as file tree); other folders → Folder;
 * files → type-specific (PDF, image, code, …).
 */
export function contextPathIcon(
	path: string,
	options?: ContextPathIconOptions | null,
): LucideIcon {
	return CONTEXT_PATH_ICONS[contextPathIconName(path, options)];
}
