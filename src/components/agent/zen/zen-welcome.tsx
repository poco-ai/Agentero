import { ChevronDown, Settings2 } from "lucide-react";
import { memo, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import agenteroLogo from "@/assets/agentero-logo.svg";
import { AgentLogo } from "@/components/agent/agent-logo";
import { AgentSwitcher } from "@/components/agent/agent-switcher";
import { StarredConferenceCard } from "@/components/agent/zen/starred-conference-card";
import {
	ActivityHeatmap,
	durationText,
	MetricSwitch,
} from "@/components/settings/activity/activity-charts";
import { settingsCardClassName } from "@/components/settings/settings-layout";
import { VaultSwitcherMenu } from "@/components/sidebar/vault-switcher-menu";
import { Button } from "@/components/ui/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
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
import type { AgentOption } from "@/lib/agent/chat-state";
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
	/** A run or a switch is in flight, so the harness cannot change. */
	agentDisabled: boolean;
	onSelectAgent: (opt: AgentOption) => void;
	onCycleAgent?: (direction: 1 | -1) => void;
	onOpenAgentSettings?: () => void;
};

/**
 * A name in the headline that doubles as the trigger of its menu. Returns the
 * `<button>` element itself rather than a component: the menu's trigger needs
 * a DOM element it can attach its props and ref to.
 *
 * With a `logo`, name and logo share one centered grid row, so the logo's
 * vertical middle is the name's whatever the font metrics are. The name comes
 * first in document order: its baseline is the baseline the button (and so the
 * headline) sits on. An icon-first flex row would hand that role to the logo,
 * whose baseline WebKit takes from its inner icon.
 */
function headlineTrigger({
	name,
	label,
	logo = null,
	disabled = false,
	loading = false,
}: {
	name: string;
	label: string;
	logo?: ReactNode;
	disabled?: boolean;
	loading?: boolean;
}) {
	return (
		<button
			type="button"
			title={label}
			disabled={disabled || loading}
			aria-busy={loading || undefined}
			className={cn(
				"group inline-flex max-w-[min(100%,16rem)] items-center gap-1 rounded-md px-1.5 align-baseline font-semibold text-foreground outline-none",
				"transition-colors duration-150",
				"hover:bg-foreground/[0.06] data-[state=open]:bg-foreground/[0.06]",
				"focus-visible:ring-1 focus-visible:ring-ring active:bg-foreground/10",
				(disabled || loading) && "cursor-default",
				loading && "animate-pulse text-muted-foreground",
			)}
		>
			{logo ? (
				<span className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2">
					<span className="col-start-2 row-start-1 truncate">{name}</span>
					<span className="col-start-1 row-start-1 flex items-center">
						{logo}
					</span>
				</span>
			) : (
				<span className="truncate">{name}</span>
			)}
			{loading ? (
				<Spinner
					aria-hidden
					className="size-[0.65em] shrink-0 text-muted-foreground"
				/>
			) : (
				<ChevronDown
					aria-hidden
					className="size-[0.55em] shrink-0 text-muted-foreground/80 transition-transform duration-150 motion-reduce:transition-none group-data-[state=open]:rotate-180"
				/>
			)}
		</button>
	);
}

function ActivitySummaryCard({ vaultPath }: { vaultPath: string | null }) {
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
		<section
			aria-label={tSettings("activity.title")}
			className={cn(settingsCardClassName, "w-full p-4 sm:p-5")}
		>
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
		</section>
	);
}

export const ZenWelcome = memo(function ZenWelcome({
	workspace,
	vaultPath,
	options,
	selectedAgentId,
	selected,
	ready,
	agentDisabled,
	onSelectAgent,
	onCycleAgent,
	onOpenAgentSettings,
	hasContext,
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
	const agentLoading = !available && !ready;
	const vaultLoading = !vaultPath && vaultBusy;

	if (workspace) {
		// One sentence per locale; the two names become the menu triggers.
		const [lead, withVault = ""] = t("zen.welcome.headline").split("{{vault}}");
		const [middle, tail = ""] = withVault.split("{{agent}}");
		const vaultName = vaultDisplayName(vaultPath);
		const agentName = selected?.name ?? t("defaultName");

		return (
			<div
				data-zen-welcome
				className="mx-auto flex w-full max-w-3xl flex-col items-center gap-6"
			>
				<h2 className="text-balance text-center font-medium text-2xl leading-tight tracking-tight text-foreground/75">
					{lead}
					<VaultSwitcherMenu
						align="center"
						trigger={headlineTrigger({
							name: vaultName,
							label: t("app:vault.switchVault"),
							disabled: vaultBusy,
							loading: vaultLoading,
						})}
						recentVaults={recentVaults}
						vaultPath={vaultPath}
						busy={vaultBusy}
						onOpenRecent={(path) => void openRecentVault(path)}
						onRemoveRecent={removeRecent}
						onOpenVault={() => void openVault()}
						onCreateVault={() => void createNewVault()}
						onOpenRemoteVault={openRemoteVault}
					/>
					{middle}
					<AgentSwitcher
						align="center"
						options={options}
						selected={selected}
						selectedAgentId={selectedAgentId}
						disabled={agentDisabled || agentLoading}
						onSelect={onSelectAgent}
						onCycleAgent={onCycleAgent}
						onOpenAgentSettings={onOpenAgentSettings}
						trigger={headlineTrigger({
							name: agentName,
							label: t("switchAgent"),
							logo:
								selected && !agentLoading ? (
									<AgentLogo
										template={selected.template}
										className="size-6"
										iconClassName="size-[1.125rem]"
									/>
								) : null,
							disabled: agentDisabled,
							loading: agentLoading,
						})}
					/>
					{tail}
				</h2>
				{!available && ready ? (
					<div className="flex flex-col items-center gap-3 text-center">
						<p className="text-muted-foreground text-sm">
							{t("agentMenu.empty")}
						</p>
						{onOpenAgentSettings && (
							<Button type="button" size="sm" onClick={onOpenAgentSettings}>
								<Settings2 />
								{t("agentMenu.openSettings")}
							</Button>
						)}
					</div>
				) : null}
				<ActivitySummaryCard vaultPath={vaultPath} />
				<StarredConferenceCard />
			</div>
		);
	}

	return (
		<Empty data-zen-welcome className="mx-auto w-full max-w-sm flex-none p-4">
			<EmptyHeader className="gap-3">
				<EmptyMedia className="mb-0">
					<img src={agenteroLogo} alt="" className="size-12" />
				</EmptyMedia>
				<EmptyTitle className="text-lg font-semibold leading-tight">
					{t(
						!available && ready
							? "zen.welcome.setup"
							: writing
								? "zen.welcome.writing"
								: hasContext
									? "zen.welcome.file"
									: "zen.welcome.sidebarHeadline",
					)}
				</EmptyTitle>
				{!available && ready ? (
					<EmptyDescription>{t("agentMenu.empty")}</EmptyDescription>
				) : null}
			</EmptyHeader>
			{!available && ready && onOpenAgentSettings ? (
				<Button type="button" size="sm" onClick={onOpenAgentSettings}>
					<Settings2 />
					{t("agentMenu.openSettings")}
				</Button>
			) : null}
		</Empty>
	);
});
