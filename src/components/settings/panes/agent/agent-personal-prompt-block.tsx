import { useTranslation } from "react-i18next";
import { SettingsSectionLabel } from "@/components/settings/settings-layout";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { AppSettings } from "@/lib/settings";

export function AgentPersonalPromptBlock({
	settings,
	patch,
}: {
	settings: AppSettings;
	patch: (p: Partial<AppSettings>) => void;
}) {
	const { t } = useTranslation("settings");
	return (
		<div data-settings-row="" className="mt-4 mb-5 flex flex-col gap-1.5">
			<SettingsSectionLabel className="mb-0">
				<Label
					data-settings-label=""
					htmlFor="agent-personal-prompt"
					className="cursor-pointer font-medium text-caption text-muted-foreground uppercase tracking-(--tracking-caps)"
				>
					{t("agent.personalPrompt.label")}
				</Label>
			</SettingsSectionLabel>
			<Textarea
				id="agent-personal-prompt"
				value={settings.agentPersonalPrompt}
				onChange={(e) =>
					patch({
						agentPersonalPrompt: e.target.value.slice(0, 8000),
					})
				}
				onBlur={() => {
					const trimmed = settings.agentPersonalPrompt.trim();
					if (trimmed !== settings.agentPersonalPrompt) {
						patch({ agentPersonalPrompt: trimmed });
					}
				}}
				placeholder={t("agent.personalPrompt.placeholder")}
				rows={4}
				className="min-h-[88px] resize-y bg-card text-xs placeholder:text-muted-foreground/50"
				spellCheck={true}
			/>
		</div>
	);
}
