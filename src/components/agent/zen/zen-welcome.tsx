import {
	ArrowUpRight,
	BookOpenCheck,
	ChartNoAxesColumn,
	ChevronDown,
	FolderOpen,
	Library,
	ListChecks,
	NotebookPen,
	PencilLine,
	Quote,
	ScanText,
	Settings2,
	SpellCheck,
} from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import agenteroAppIcon from "@/assets/agentero-app-icon.svg";
import { AgentSwitcher } from "@/components/agent/agent-switcher";
import { StarredConferenceCard } from "@/components/agent/zen/starred-conference-card";
import {
	ActivityHeatmap,
	durationText,
	MetricSwitch,
} from "@/components/settings/activity/activity-charts";
import { VaultSwitcherMenu } from "@/components/sidebar/vault-switcher-menu";
import { Button } from "@/components/ui/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import { Kbd } from "@/components/ui/kbd";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { useVaultStore } from "@/hooks/use-app-stores";
import { useUsageBoard } from "@/hooks/use-usage-board";
import type { UsageDayStat } from "@/lib/activity/api";
import {
	type ActivityMetric,
	boardQueryRange,
	formatTokenCount,
	sumDays,
	tokensReported,
} from "@/lib/activity/board";

import {
	type AgentOption,
	type SuggestionKey,
	suggestionItems,
} from "@/lib/agent/chat-state";
import { cn } from "@/lib/core/utils";
import { vaultDisplayName } from "@/lib/vault";
import { workspaceStore } from "@/lib/workspace/store";
import {
	createNewVault,
	openRecentVault,
	openRemoteVault,
	openVault,
	removeRecent,
} from "@/lib/workspace/vault-actions";
import { isTexPath } from "@/lib/workspace/viewer";

export type ZenWelcomeProps = {
	vaultPath: string | null;
	/** Harness menu rows. */
	options: AgentOption[];
	selectedAgentId: string | null;
	selected: AgentOption | undefined;
	workspace: boolean;
	hasContext: boolean;
	ready: boolean;
	onStart: (text: string, key?: SuggestionKey) => void;
	/** A run or a switch is in flight, so the harness cannot change. */
	agentDisabled: boolean;
	onSelectAgent: (opt: AgentOption) => void;
	onOpenAgentSettings?: () => void;
};

// Keeping the board inside PopoverContent defers its query until opened.
function ActivitySummary({ vaultPath }: { vaultPath: string | null }) {
	const { t: tSettings } = useTranslation("settings");
	const { board, today, weekStartsOn, loaded } = useUsageBoard(vaultPath);
	const [metric, setMetric] = useState<ActivityMetric>("reading");

	const { startDay, endDay } = boardQueryRange(today, weekStartsOn);
	const periodSum = (pick: (day: UsageDayStat) => number) =>
		sumDays(board.days, startDay, endDay, pick);
	const periodValue =
		metric === "reading"
			? durationText(
					tSettings,
					periodSum((day) => day.readingMs),
				)
			: tokensReported(board)
				? formatTokenCount(periodSum((day) => day.tokens))
				: tSettings("activity.week.unreported");

	return (
		<>
			<div className="flex items-center justify-between gap-3">
				<div className="flex min-w-0 items-baseline gap-2">
					<h3 className="shrink-0 text-muted-foreground text-sm">
						{tSettings("activity.heatmap.reading")}
					</h3>
					<p className="min-w-0 truncate font-semibold text-base tabular-nums">
						{loaded ? periodValue : "\u00A0"}
					</p>
				</div>
				<MetricSwitch value={metric} onChange={setMetric} />
			</div>
			<div className="mt-3">
				<ActivityHeatmap
					days={board.days}
					today={today}
					weekStartsOn={weekStartsOn}
					metric={metric}
					fill
				/>
			</div>
		</>
	);
}

const icons = {
	summarizePaper: ScanText,
	askLibrary: Library,
	listClaims: ListChecks,
	draftRelatedWork: NotebookPen,
	continueManuscript: PencilLine,
	tightenProse: SpellCheck,
	pressArgument: BookOpenCheck,
	citeFromLibrary: Quote,
};

export const ZenWelcome = memo(function ZenWelcome({
	workspace,
	vaultPath,
	options,
	selectedAgentId,
	selected,
	ready,
	agentDisabled,
	onSelectAgent,
	onOpenAgentSettings,
	hasContext,
	onStart,
}: ZenWelcomeProps) {
	const { t } = useTranslation(["agent", "app"]);
	const recentVaults = useVaultStore((s) => s.recentVaults);
	const vaultBusy = useVaultStore((s) => s.busy);
	const writing = useStore(workspaceStore, (state) => {
		if (!hasContext) return false;
		const tab = state.tabs.find((tab) => tab.id === state.activeTabId);
		return Boolean(tab && (tab.texRoot || isTexPath(tab.path)));
	});
	const available = options.length > 0;
	return (
		<Empty
			data-zen-welcome
			className={cn(
				"mx-auto w-full max-w-xl flex-none items-stretch gap-5 p-0 text-left",
				workspace && "max-w-none gap-6",
			)}
		>
			<EmptyHeader className="max-w-full items-start gap-2">
				{workspace && (
					<EmptyMedia className="mb-1">
						<img src={agenteroAppIcon} alt="" className="size-12" />
					</EmptyMedia>
				)}
				<EmptyTitle
					className={cn(
						"text-lg font-semibold leading-tight",
						workspace && "text-2xl @min-[38rem]/chat:text-[28px]",
					)}
				>
					{t(
						!available && ready
							? "zen.welcome.setup"
							: writing
								? "zen.welcome.writing"
								: hasContext
									? "zen.welcome.file"
									: "zen.welcome.headline",
					)}
				</EmptyTitle>
				{workspace && (
					<div className="-ml-2 flex w-full min-w-0 flex-wrap items-center gap-1 text-muted-foreground">
						<VaultSwitcherMenu
							align="center"
							trigger={
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="min-w-0 max-w-52 shrink gap-1.5 px-2"
									aria-label={t("app:vault.switchVault")}
									disabled={vaultBusy}
								>
									<FolderOpen className="size-4 text-muted-foreground" />
									<span className="truncate">
										{vaultDisplayName(vaultPath)}
									</span>
									<ChevronDown className="size-3 text-muted-foreground" />
								</Button>
							}
							recentVaults={recentVaults}
							vaultPath={vaultPath}
							busy={vaultBusy}
							onOpenRecent={(path) => void openRecentVault(path)}
							onRemoveRecent={removeRecent}
							onOpenVault={() => void openVault()}
							onCreateVault={() => void createNewVault()}
							onOpenRemoteVault={openRemoteVault}
						/>

						<span aria-hidden className="text-border">
							/
						</span>
						<AgentSwitcher
							options={options}
							selected={selected}
							selectedAgentId={selectedAgentId}
							disabled={agentDisabled}
							onSelect={onSelectAgent}
							onOpenAgentSettings={onOpenAgentSettings}
						/>
						<Popover>
							<PopoverTrigger asChild>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									className="ml-auto text-xs text-muted-foreground"
									aria-label={t("zen.welcome.activity")}
									title={t("zen.welcome.activity")}
								>
									<ChartNoAxesColumn />
									<span className="hidden @min-[28rem]/chat:inline">
										{t("zen.welcome.activity")}
									</span>
								</Button>
							</PopoverTrigger>
							<PopoverContent
								align="end"
								className="max-h-(--radix-popover-content-available-height) w-[min(42rem,calc(100vw-2rem))] overflow-auto p-4"
							>
								<ActivitySummary vaultPath={vaultPath} />
							</PopoverContent>
						</Popover>
					</div>
				)}
				{!workspace && available && (
					<EmptyDescription className="text-xs">
						{t("zen.welcome.draftHint")}
					</EmptyDescription>
				)}
			</EmptyHeader>
			{available ? (
				<div className="grid min-w-0 grid-cols-1 gap-1.5 @min-[30rem]/chat:grid-cols-2 @min-[30rem]/chat:gap-2.5">
					{suggestionItems(writing).map(({ key, workflow }) => {
						const Icon = icons[key];
						const label = t(`suggestions.${key}`);
						const prompt = t(`starterPrompts.${key}`);
						const selectSource =
							!hasContext && (key === "summarizePaper" || key === "listClaims");
						return (
							<Button
								key={key}
								variant="outline"
								type="button"
								title={prompt}
								disabled={agentDisabled}
								className="group h-auto min-w-0 justify-start gap-2.5 rounded-xl border-border/80 bg-card px-3 py-2.5 text-left text-sm font-normal whitespace-normal shadow-none hover:bg-muted/60 @min-[30rem]/chat:px-4 @min-[30rem]/chat:py-3.5"
								onClick={() =>
									onStart(
										selectSource ? `${prompt} @` : prompt,
										workflow !== undefined ? key : undefined,
									)
								}
							>
								<Icon className="size-4 text-muted-foreground group-hover:text-foreground" />
								<span className="min-w-0 flex-1">{label}</span>
								<ArrowUpRight className="size-3.5 text-muted-foreground/60 group-hover:text-foreground" />
							</Button>
						);
					})}
				</div>
			) : ready ? (
				<div className="space-y-4">
					<EmptyDescription>{t("agentMenu.empty")}</EmptyDescription>
					{onOpenAgentSettings && (
						<Button type="button" size="sm" onClick={onOpenAgentSettings}>
							<Settings2 />
							{t("agentMenu.openSettings")}
						</Button>
					)}
				</div>
			) : (
				<EmptyDescription className="flex items-center gap-2">
					<Spinner />
					{t("zen.welcome.loading")}
				</EmptyDescription>
			)}
			{workspace && available && (
				<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
					<span className="hidden @min-[38rem]/chat:inline">
						{t("zen.welcome.draftHint")}
					</span>
					<Button
						variant="ghost"
						size="xs"
						type="button"
						className="gap-1.5 text-xs font-normal"
						onClick={() => onStart("@")}
					>
						<Kbd aria-hidden>@</Kbd>
						{t("zen.welcome.sources")}
					</Button>
					<Button
						variant="ghost"
						size="xs"
						type="button"
						className="gap-1.5 text-xs font-normal"
						onClick={() => onStart("/")}
					>
						<Kbd aria-hidden>/</Kbd>
						{t("zen.welcome.commands")}
					</Button>
				</div>
			)}
			{workspace && <StarredConferenceCard />}
		</Empty>
	);
});
