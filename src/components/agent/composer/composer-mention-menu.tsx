import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { COMPOSER_MENU_SURFACE } from "@/components/agent/composer/composer-menu-surface";
import { ContextPathIcon } from "@/components/agent/context-path-icon";
import { PopoverContent } from "@/components/ui/popover";
import { useVaultStore } from "@/hooks/use-app-stores";
import { isMentionFolder, mentionCandidateLabel } from "@/lib/agent/mention";
import { lookupPlazaMention } from "@/lib/agent/plaza-mention";
import { cn } from "@/lib/core/utils";
import { joinVaultPath, treeFindNode } from "@/lib/vault";
import { loadDirChildren } from "@/lib/vault/store";
import { AGENT_COMPOSER_INPUT_ATTR } from "@/lib/workspace/agent/composer-focus";

/** Must render inside the composer `Popover` subtree — `PopoverContent` needs its context. */
export function ComposerMentionMenu({
	baseId,
	mentionBrowseRoot,
	mentionOptions,
	mentionActiveIndex,
	directoryPathSet,
	paperPathSet,
	labelForPath,
	onLeaveMentionFolder,
	onEnterMentionFolder,
	onAttachMention,
	onMentionActiveIndexChange,
}: {
	baseId: string;
	mentionBrowseRoot: string | null;
	mentionOptions: string[];
	mentionActiveIndex: number;
	directoryPathSet: ReadonlySet<string>;
	paperPathSet: ReadonlySet<string>;
	labelForPath: (path: string) => string;
	onLeaveMentionFolder: () => void;
	onEnterMentionFolder: (path: string) => void;
	onAttachMention: (path: string) => void;
	onMentionActiveIndexChange: (index: number) => void;
}) {
	const { t } = useTranslation(["agent", "common"]);
	const tree = useVaultStore((state) => state.tree);
	const vault = useVaultStore((state) => state.vaultPath);
	const pendingDir = useMemo(() => {
		if (!vault || !mentionBrowseRoot) return null;
		const dir = treeFindNode(tree, joinVaultPath(vault, mentionBrowseRoot));
		return dir?.childrenPending ? dir.path : null;
	}, [tree, vault, mentionBrowseRoot]);
	const [loading, setLoading] = useState(false);
	useEffect(() => {
		if (!pendingDir) return;
		let active = true;
		setLoading(true);
		void loadDirChildren(pendingDir).finally(() => {
			if (active) setLoading(false);
		});
		return () => {
			active = false;
		};
	}, [pendingDir]);

	const [list, setList] = useState<HTMLDivElement | null>(null);
	const rows = useVirtualizer({
		count: mentionOptions.length,
		getScrollElement: () => list,
		getItemKey: (index) => mentionOptions[index],
		estimateSize: () => (mentionBrowseRoot ? 32 : 48),
		overscan: 5,
	});
	useLayoutEffect(() => {
		if (mentionOptions[mentionActiveIndex]) {
			rows.scrollToIndex(mentionActiveIndex, { align: "auto" });
		}
	}, [mentionOptions, mentionActiveIndex, rows]);

	const active = mentionOptions[mentionActiveIndex];
	const activeFolder =
		active && isMentionFolder(active, directoryPathSet, paperPathSet);
	return (
		<PopoverContent
			side="top"
			align="start"
			sideOffset={8}
			onOpenAutoFocus={(event) => event.preventDefault()}
			onCloseAutoFocus={(event) => event.preventDefault()}
			onMouseDown={(event) => event.preventDefault()}
			onEscapeKeyDown={(event) => event.preventDefault()}
			onWheel={(event) => event.stopPropagation()}
			onInteractOutside={(event) => {
				if (
					event.target instanceof HTMLElement &&
					event.target.closest(
						`[${AGENT_COMPOSER_INPUT_ATTR}], [data-composer-inline-editor], [data-composer-trigger-button]`,
					)
				) {
					event.preventDefault();
				}
			}}
			className={cn(COMPOSER_MENU_SURFACE, "overflow-hidden")}
		>
			{mentionBrowseRoot ? (
				<div className="mb-0.5 flex shrink-0 items-center gap-0.5 border-border/60 border-b px-0.5 pb-1">
					<button
						type="button"
						className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
						aria-label={t("composer.mentionBack")}
						title={`${t("composer.mentionBack")} (Shift+Tab)`}
						onClick={onLeaveMentionFolder}
					>
						<ChevronLeft className="size-3.5" aria-hidden />
					</button>
					<span
						className="min-w-0 flex-1 truncate pr-1 text-muted-foreground text-xs"
						title={mentionBrowseRoot}
					>
						{mentionBrowseRoot}
					</span>
				</div>
			) : null}
			<div
				ref={setList}
				id={`${baseId}-mention-menu`}
				role="listbox"
				aria-label={t("composer.addMenu.tooltip")}
				className="agentero-scroll min-h-0 max-h-80 overflow-y-auto overscroll-contain"
			>
				{mentionOptions.length === 0 ? (
					<div className="px-2 py-2 text-muted-foreground text-xs">
						{pendingDir && loading
							? t("common:loading")
							: t("composer.addMenu.empty")}
					</div>
				) : (
					<div
						className="relative w-full"
						style={{ height: rows.getTotalSize() }}
					>
						{rows.getVirtualItems().map((row) => {
							const index = row.index;
							const path = mentionOptions[index];
							// Plaza rows: paper title as label, source name as the hint line.
							const plazaEntry = lookupPlazaMention(path);
							const label =
								plazaEntry?.title.trim() ||
								mentionCandidateLabel(path, paperPathSet, labelForPath);
							const hint = plazaEntry
								? plazaEntry.sourceLabel
								: !mentionBrowseRoot && label !== path && path.includes("/")
									? path
									: null;
							const rowTitle = plazaEntry
								? `${plazaEntry.title} · ${plazaEntry.sourceLabel}`
								: path;
							const showPathHint = Boolean(hint);
							const canEnter = isMentionFolder(
								path,
								directoryPathSet,
								paperPathSet,
							);
							return (
								<div
									key={path}
									ref={rows.measureElement}
									data-index={index}
									style={{ transform: `translateY(${row.start}px)` }}
									onPointerMove={() => onMentionActiveIndexChange(index)}
									className={cn(
										"absolute top-0 left-0 flex w-full items-center gap-0.5 rounded-md text-sm",
										mentionActiveIndex === index
											? "bg-muted"
											: "hover:bg-muted/70",
									)}
								>
									<button
										type="button"
										id={`${baseId}-mention-option-${index}`}
										role="option"
										tabIndex={-1}
										aria-setsize={mentionOptions.length}
										aria-posinset={index + 1}
										aria-selected={mentionActiveIndex === index}
										className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left focus-visible:outline-none"
										onClick={() => onAttachMention(path)}
									>
										<ContextPathIcon
											path={path}
											directoryPaths={directoryPathSet}
											paperPaths={paperPathSet}
										/>
										<span className="min-w-0 flex-1 truncate">
											<span className="block truncate" title={rowTitle}>
												{label}
											</span>
											{showPathHint ? (
												<span
													className="block truncate text-caption text-muted-foreground"
													title={rowTitle}
												>
													{hint}
												</span>
											) : null}
										</span>
									</button>
									{canEnter ? (
										<button
											type="button"
											tabIndex={-1}
											className="mr-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
											aria-label={t("composer.mentionEnterFolder", {
												name: label,
											})}
											title={t("composer.mentionEnterFolder", {
												name: label,
											})}
											onClick={(e) => {
												e.preventDefault();
												e.stopPropagation();
												onEnterMentionFolder(path);
											}}
										>
											<ChevronRight className="size-3.5" aria-hidden />
										</button>
									) : (
										<span className="mr-0.5 size-7 shrink-0" />
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>
			{active || mentionBrowseRoot ? (
				<div className="mt-1 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-border/60 border-t px-2 pt-1.5 pb-1 text-caption text-muted-foreground">
					{active ? (
						<span>
							{activeFolder
								? t("composer.mentionFolderHint")
								: t("composer.mentionFileHint")}
						</span>
					) : null}
					{mentionBrowseRoot ? (
						<span>{t("composer.mentionBackHint")}</span>
					) : null}
				</div>
			) : null}
		</PopoverContent>
	);
}
