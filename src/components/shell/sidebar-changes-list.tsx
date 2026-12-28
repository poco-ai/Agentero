/**
 * Git-like Changes list for the right `<aside>` of `SidebarFilesPanel`.
 *
 * Shows pending unreviewed files (`M`/`A`/`D`, `+X -Y`, hover Accept/Revert
 * icons, Accept All button) and a collapsible Recently Confirmed history list.
 */

import { Check, CheckCheck, ChevronRight, FileDiff, Undo2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { contextPathIcon } from "@/components/agent/path-icon";
import { DiffStatCounts } from "@/components/shell/diff-stat-counts";
import {
	FILE_TREE_ROW_SELECTED_STATE,
	FILE_TREE_ROW_STATE,
	TREE_ROW_ACTION_SELECTED_STATE,
	TREE_ROW_ACTION_STATE,
} from "@/components/sidebar/tree-row-styles";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import type {
	ConfirmedReviewChange,
	ReviewChangeStatus,
	ReviewFileChange,
} from "@/lib/review/api";
import { acceptAllReviewFiles, acceptReviewFile } from "@/lib/review/store";
import { DIFF_TONES } from "@/lib/ui/diff-tokens";
import { revertReviewFile } from "@/lib/workspace/actions/review-revert";

function statusLetter(status: ReviewChangeStatus): "M" | "A" | "D" {
	if (status === "added") return "A";
	if (status === "deleted") return "D";
	return "M";
}

function statusLetterClass(
	status: ReviewChangeStatus,
	selected: boolean,
): string {
	if (selected) return "text-sidebar-primary-foreground/90";
	if (status === "added") return DIFF_TONES.insert.stat;
	if (status === "deleted") return DIFF_TONES.delete.stat;
	return DIFF_TONES.modified.stat;
}

function parentDirOf(relPath: string): string {
	const idx = relPath.lastIndexOf("/");
	return idx > 0 ? relPath.slice(0, idx) : "";
}

export function SidebarChangesList({
	vaultPath,
	pending,
	confirmed,
	query,
	selectedRelPath,
	selectedConfirmedId,
	onSelectPending,
	onSelectConfirmed,
}: {
	vaultPath: string;
	pending: readonly ReviewFileChange[];
	confirmed: readonly ConfirmedReviewChange[];
	query: string;
	selectedRelPath: string | null;
	selectedConfirmedId: string | null;
	onSelectPending: (change: ReviewFileChange) => void;
	onSelectConfirmed: (change: ConfirmedReviewChange) => void;
}) {
	const { t } = useTranslation("app");
	const [confirmedOpen, setConfirmedOpen] = useState(false);
	const [busyKey, setBusyKey] = useState<string | null>(null);

	const needle = query.trim().toLowerCase();
	const filteredPending = needle
		? pending.filter((item) => item.relPath.toLowerCase().includes(needle))
		: pending;
	const filteredConfirmed = needle
		? confirmed.filter((item) => item.relPath.toLowerCase().includes(needle))
		: confirmed;

	const runAction = async (key: string, fn: () => Promise<unknown>) => {
		if (busyKey) return;
		setBusyKey(key);
		try {
			await fn();
		} finally {
			setBusyKey(null);
		}
	};

	return (
		<div className="@container/changes agentero-scroll flex h-full min-h-0 flex-col overflow-y-auto px-2 pb-2">
			<div className="flex shrink-0 items-center justify-between px-1 pb-1">
				<span className="font-medium text-muted-foreground text-xs">
					{t("sidebarTabs.changesTab")}
					{pending.length > 0 ? (
						<span className="ml-1 tabular-nums text-caption opacity-75">
							({pending.length})
						</span>
					) : null}
				</span>
				{pending.length > 0 ? (
					<Button
						type="button"
						variant="ghost"
						size="xs"
						disabled={busyKey !== null}
						className="h-6 gap-1 px-1.5 text-caption text-muted-foreground hover:text-foreground"
						onClick={() =>
							void runAction("__all__", () => acceptAllReviewFiles(vaultPath))
						}
						title={t("reviewDiff.acceptAll")}
					>
						<CheckCheck className="size-3.5" aria-hidden />
						<span>{t("reviewDiff.acceptAll")}</span>
					</Button>
				) : null}
			</div>

			{filteredPending.length === 0 ? (
				<div className="flex flex-col items-center gap-1.5 px-3 py-8 text-center">
					<FileDiff
						className="size-7 text-muted-foreground/45"
						strokeWidth={1.3}
						aria-hidden
					/>
					<p className="font-medium text-muted-foreground text-xs">
						{needle
							? t("sidebarTabs.noMatchingFiles")
							: t("reviewDiff.noPendingChanges")}
					</p>
					{!needle ? (
						<p className="text-caption text-muted-foreground/75">
							{t("reviewDiff.noPendingHint")}
						</p>
					) : null}
				</div>
			) : (
				<div className="flex flex-col gap-0.5">
					{filteredPending.map((item) => {
						const Icon = contextPathIcon(item.relPath);
						const selected =
							selectedConfirmedId === null && selectedRelPath === item.relPath;
						const name = basenameOf(item.relPath);
						const dir = parentDirOf(item.relPath);
						const rowBusy = busyKey === item.relPath || busyKey === "__all__";
						return (
							<div
								key={item.relPath}
								className={cn(
									"group relative flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs",
									selected ? FILE_TREE_ROW_SELECTED_STATE : FILE_TREE_ROW_STATE,
								)}
							>
								<button
									type="button"
									className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
									title={item.relPath}
									onClick={() => onSelectPending(item)}
								>
									<Icon
										className="size-3.5 shrink-0 text-muted-foreground"
										aria-hidden
									/>
									<span className="min-w-0 flex-1">
										<span className="block truncate font-medium">{name}</span>
										{dir ? (
											<span
												className={cn(
													"block truncate text-micro",
													selected
														? "text-sidebar-primary-foreground/75"
														: "text-muted-foreground/75",
												)}
											>
												{dir}
											</span>
										) : null}
									</span>
								</button>

								<span className="hidden shrink-0 items-center gap-1.5 @[260px]/changes:flex @[260px]/changes:group-focus-within:hidden @[260px]/changes:group-hover:hidden">
									<DiffStatCounts
										added={item.addedWords}
										removed={item.removedWords}
										hideZero
										selected={selected}
										className="text-caption"
									/>
									<span
										className={cn(
											"w-3.5 text-center font-sans font-semibold text-caption",
											statusLetterClass(item.status, selected),
										)}
									>
										{statusLetter(item.status)}
									</span>
								</span>

								<div className="hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
									<button
										type="button"
										disabled={rowBusy}
										aria-label={t("reviewDiff.revert")}
										title={t("reviewDiff.revert")}
										onClick={(e) => {
											e.stopPropagation();
											void runAction(item.relPath, () =>
												revertReviewFile(vaultPath, item.relPath, item),
											);
										}}
										className={cn(
											"flex size-5 items-center justify-center rounded transition-colors",
											selected
												? TREE_ROW_ACTION_SELECTED_STATE
												: TREE_ROW_ACTION_STATE,
										)}
									>
										<Undo2 className="size-3" aria-hidden />
									</button>
									<button
										type="button"
										disabled={rowBusy}
										aria-label={t("reviewDiff.accept")}
										title={t("reviewDiff.accept")}
										onClick={(e) => {
											e.stopPropagation();
											void runAction(item.relPath, () =>
												acceptReviewFile(vaultPath, item.relPath, item),
											);
										}}
										className={cn(
											"flex size-5 items-center justify-center rounded transition-colors",
											selected
												? TREE_ROW_ACTION_SELECTED_STATE
												: TREE_ROW_ACTION_STATE,
										)}
									>
										<Check className="size-3" aria-hidden />
									</button>
								</div>
							</div>
						);
					})}
				</div>
			)}

			{filteredConfirmed.length > 0 ? (
				<Collapsible
					open={confirmedOpen}
					onOpenChange={setConfirmedOpen}
					className="mt-3 border-(--hairline) border-t pt-2"
				>
					<CollapsibleTrigger className="flex w-full items-center gap-1 rounded px-1 py-1 text-left font-medium text-caption text-muted-foreground transition-colors hover:text-foreground">
						<ChevronRight
							className={cn(
								"size-3 shrink-0 transition-transform",
								confirmedOpen && "rotate-90",
							)}
							aria-hidden
						/>
						<span className="truncate">
							{t("reviewDiff.recentlyConfirmed")}
						</span>
						<span className="ml-auto tabular-nums opacity-75">
							{filteredConfirmed.length}
						</span>
					</CollapsibleTrigger>
					<CollapsibleContent className="mt-0.5 flex flex-col gap-0.5">
						{filteredConfirmed.map((item) => {
							const Icon = contextPathIcon(item.relPath);
							const selected = selectedConfirmedId === item.id;
							return (
								<button
									key={item.id}
									type="button"
									title={item.relPath}
									onClick={() => onSelectConfirmed(item)}
									className={cn(
										"flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs opacity-80 hover:opacity-100",
										selected
											? FILE_TREE_ROW_SELECTED_STATE
											: FILE_TREE_ROW_STATE,
									)}
								>
									<Icon
										className="size-3.5 shrink-0 text-muted-foreground"
										aria-hidden
									/>
									<span className="min-w-0 flex-1 truncate">
										{basenameOf(item.relPath)}
									</span>
									<DiffStatCounts
										added={item.addedWords ?? item.addedLines}
										removed={item.removedWords ?? item.removedLines}
										muted
										selected={selected}
										className="hidden text-micro opacity-80 @[260px]/changes:inline-flex"
									/>
								</button>
							);
						})}
					</CollapsibleContent>
				</Collapsible>
			) : null}
		</div>
	);
}
