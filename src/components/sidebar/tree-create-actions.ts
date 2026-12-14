import {
	BookPlus,
	FilePlus,
	FileText,
	FlaskConical,
	FolderPlus,
	Table2,
} from "lucide-react";
import type { TreeCreateKind } from "@/lib/vault/store";

export const TREE_CREATE_ACTIONS = {
	note: { label: "newNoteLabel", Icon: FileText },
	file: { label: "fileTree.newFile", Icon: FilePlus },
	folder: { label: "fileTree.newFolder", Icon: FolderPlus },
	project: { label: "writing.newProject", Icon: BookPlus },
	table: { label: "newTableLabel", Icon: Table2 },
	experiment: { label: "newExperimentLabel", Icon: FlaskConical },
} as const satisfies Record<
	TreeCreateKind,
	{ label: string; Icon: typeof FileText }
>;
