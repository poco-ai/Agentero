/**
 * Compact, restrained changed-files card rendered at the bottom of an assistant
 * turn that modified vault files.
 *
 * - 1 file: compact single clickable row (icon, filename, M/A/D, +X -Y, reviewed badge)
 * - Multiple files: compact collapsible summary header with per-file rows inside
 * - Clicking any row opens/expands the right sidebar, activates the `files` panel,
 *   highlights the file in Changes, and opens it directly in Diff view.
 */

import { Check, ChevronDown, FileDiff } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { contextPathIcon } from "@/components/agent/path-icon";
import { DiffStatCounts } from "@/components/shell/diff-stat-counts";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import type { AgentTurnFileChange } from "@/generated/bindings";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { reviewStore } from "@/lib/review/store";
import { DIFF_TONES } from "@/lib/ui/diff-tokens";
import { openFileInSidebarDiff } from "@/lib/workspace/sidebar-tab-actions";

function statusLetter(status: string): "M" | "A" | "D" {
	if (status === "added") return "A";
	if (status === "deleted") return "D";
	return "M";
}

function statusTone(status: string): string {
	if (status === "added") return DIFF_TONES.insert.stat;
	if (status === "deleted") return DIFF_TONES.delete.stat;
	return DIFF_TONES.modified.stat;
}

function parentDirOf(relPath: string): string {
	const idx = relPath.lastIndexOf("/");
	return idx > 0 ? relPath.slice(0, idx) : "";
}

function TurnChangeRow({
	file,
	isPending,
	compact = false,
	onOpen,
}: {
	file: AgentTurnFileChange;
	isPending: boolean;
	compact?: boolean;
	onOpen: (file: AgentTurnFileChange, isPending: boolean) => void;
}) {
	const { t } = useTranslation("agent");
	const Icon = contextPathIcon(file.path);
	const name = basenameOf(file.path);
	const dir = parentDirOf(file.path);

	return (
		<button
			type="button"
			title={`${file.path} · ${t("turnChanges.openDiff")}`}
			onClick={() => onOpen(file, isPending)}
			className={cn(
				"group/row flex w-full items-center gap-2 text-left text-xs transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
				compact ? "px-2.5 py-1.5" : "rounded-lg px-2.5 py-1.5",
			)}
		>
			<Icon
				className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/row:text-foreground"
				aria-hidden
			/>
			<span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
				{name}
				{dir ? (
					<span className="ml-1.5 font-normal text-[11px] text-muted-foreground/70">
						{dir}
					</span>
				) : null}
			</span>
			<span className="flex shrink-0 items-center gap-1.5">
				<DiffStatCounts
					added={file.addedWords ?? file.addedLines}
					removed={file.removedWords ?? file.removedLines}
					hideZero
					className="text-[11px]"
				/>
				<span
					className={cn(
						"w-3.5 text-center font-sans font-semibold text-[11px]",
						statusTone(file.status),
					)}
				>
					{statusLetter(file.status)}
				</span>
			</span>
			{!isPending ? (
				<span
					title={t("turnChanges.reviewed")}
					className="inline-flex shrink-0 items-center text-emerald-600/80 dark:text-emerald-400/80"
				>
					<Check className="size-3" aria-hidden />
					<span className="sr-only">{t("turnChanges.reviewed")}</span>
				</span>
			) : null}
		</button>
	);
}

export function TurnChangesCard({
	files,
	onOpenFile,
}: {
	files: readonly AgentTurnFileChange[];
	/** Optional override for tests; defaults to opening the file in the right-sidebar Diff view. */
	onOpenFile?: (file: AgentTurnFileChange, isPending: boolean) => void;
}) {
	const { t } = useTranslation("agent");
	const [open, setOpen] = useState(false);
	const pending = useStore(reviewStore, (s) => s.pending);

	const pendingSet = useMemo(
		() => new Set(pending.map((item) => item.relPath)),
		[pending],
	);

	if (files.length === 0) return null;

	const handleOpen = (file: AgentTurnFileChange, isPending: boolean) => {
		if (onOpenFile) {
			onOpenFile(file, isPending);
			return;
		}
		const status =
			file.status === "added" ||
			file.status === "deleted" ||
			file.status === "modified"
				? file.status
				: null;
		openFileInSidebarDiff(file.path, {
			status,
			beforeSnapshotId: file.beforeSnapshotId ?? null,
			afterSnapshotId: file.afterSnapshotId ?? null,
			focusChangesTab: true,
		});
	};

	if (files.length === 1) {
		const only = files[0];
		return (
			<div className="w-full overflow-hidden rounded-lg border border-border/60 bg-muted/20">
				<TurnChangeRow
					file={only}
					isPending={pendingSet.has(only.path)}
					onOpen={handleOpen}
				/>
			</div>
		);
	}

	const totalAdded = files.reduce(
		(sum, f) => sum + (f.addedWords ?? f.addedLines),
		0,
	);
	const totalRemoved = files.reduce(
		(sum, f) => sum + (f.removedWords ?? f.removedLines),
		0,
	);
	// Interleaved turns can leave several distinct intervals for one file.
	const occurrences = new Map<string, number>();
	const rows = files.map((file) => {
		const ordinal = (occurrences.get(file.path) ?? 0) + 1;
		occurrences.set(file.path, ordinal);
		return { file, key: `${file.path}:${ordinal}` };
	});
	const allReviewed = files.every((f) => !pendingSet.has(f.path));

	return (
		<Collapsible
			open={open}
			onOpenChange={setOpen}
			className="w-full overflow-hidden rounded-lg border border-border/60 bg-muted/20"
		>
			<CollapsibleTrigger className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
				<FileDiff
					className="size-3.5 shrink-0 text-muted-foreground"
					aria-hidden
				/>
				<span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
					{t("turnChanges.filesChanged", {
						count: occurrences.size,
					})}
				</span>
				<DiffStatCounts
					added={totalAdded}
					removed={totalRemoved}
					hideZero
					className="text-[11px]"
				/>
				{allReviewed ? (
					<span
						title={t("turnChanges.reviewed")}
						className="inline-flex shrink-0 items-center text-emerald-600/80 dark:text-emerald-400/80"
					>
						<Check className="size-3" aria-hidden />
						<span className="sr-only">{t("turnChanges.reviewed")}</span>
					</span>
				) : null}
				<ChevronDown
					className={cn(
						"size-3.5 shrink-0 text-muted-foreground transition-transform",
						open && "rotate-180",
					)}
					aria-hidden
				/>
			</CollapsibleTrigger>
			<CollapsibleContent className="divide-y divide-border/40 border-border/50 border-t bg-background/40">
				{rows.map(({ file, key }) => (
					<TurnChangeRow
						key={key}
						file={file}
						compact
						isPending={pendingSet.has(file.path)}
						onOpen={handleOpen}
					/>
				))}
			</CollapsibleContent>
		</Collapsible>
	);
}
