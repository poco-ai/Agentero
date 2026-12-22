import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ComposerCustomizeDialog } from "@/components/agent/composer/composer-customize-dialog";
import {
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useComposerQuickActions } from "@/hooks/use-app-stores";
import { getVisibleAddMenuBuiltins } from "@/lib/agent/composer-quick-actions";

export function AgentComposerQuickActionsBlock() {
	const { t } = useTranslation("settings");
	const [dialogOpen, setDialogOpen] = useState(false);

	const addMenuOrder = useComposerQuickActions((s) => s.addMenuOrder);
	const hiddenAddMenuIds = useComposerQuickActions((s) => s.hiddenAddMenuIds);
	const quickActions = useComposerQuickActions((s) => s.quickActions);
	const quickBarVisible = useComposerQuickActions((s) => s.quickBarVisible);
	const setQuickBarVisible = useComposerQuickActions(
		(s) => s.setQuickBarVisible,
	);

	const visibleBuiltins = getVisibleAddMenuBuiltins({
		addMenuOrder,
		hiddenAddMenuIds,
	}).length;
	const totalBuiltins = addMenuOrder.length;
	const actionCount = quickActions.length;

	const summary =
		actionCount === 0
			? t("agent.composerQuickActions.summaryNone", {
					visible: visibleBuiltins,
					total: totalBuiltins,
				})
			: actionCount === 1
				? t("agent.composerQuickActions.summaryOne", {
						visible: visibleBuiltins,
						total: totalBuiltins,
					})
				: t("agent.composerQuickActions.summaryMany", {
						count: actionCount,
						visible: visibleBuiltins,
						total: totalBuiltins,
					});

	const switchId = "agent-composer-quick-bar";

	return (
		<>
			<SettingsSectionLabel className="mt-4">
				{t("agent.composerQuickActions.section")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow
					label={t("agent.composerQuickActions.showBarLabel")}
					htmlFor={switchId}
					description={t("agent.composerQuickActions.showBarDescription")}
				>
					<Switch
						id={switchId}
						checked={quickBarVisible}
						onCheckedChange={setQuickBarVisible}
					/>
				</SettingsRow>
				<SettingsRow
					label={t("agent.composerQuickActions.manageLabel")}
					description={summary}
				>
					<Button
						type="button"
						variant="outline"
						size="sm"
						onClick={() => setDialogOpen(true)}
					>
						{t("agent.composerQuickActions.manageButton")}
					</Button>
				</SettingsRow>
			</SettingsGroup>
			<ComposerCustomizeDialog open={dialogOpen} onOpenChange={setDialogOpen} />
		</>
	);
}
