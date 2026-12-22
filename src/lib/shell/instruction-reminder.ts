import i18n from "@/i18n";
import { matchesVault } from "@/lib/core/path";
import { notifyAction, notifySuccess } from "@/lib/platform/notify";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { instructionGroups, vaultInstructions } from "@/lib/vault/instructions";
import { getVaultPath } from "@/lib/vault/store";
export async function checkInstructions(path: string) {
	const plan = await vaultInstructions(path, "on_open");
	if (!matchesVault(getVaultPath(), path)) return;
	if (plan.changed.length > 0)
		notifySuccess(
			i18n.t("settings:agent.instructions.done", {
				names: plan.changed.join(", "),
			}),
		);
	const available = instructionGroups(plan.packages).filter(
		(group) => group.status === "update" || group.status === "new",
	);
	if (!available.length) return;
	const key = `${STORAGE_KEYS.instructionsPrefix}${path}`;
	const targets = available
		.flatMap(({ items }) => items.map((p) => p.target))
		.join(",");
	if (localStorage.getItem(key) === targets) return;
	notifyAction(
		[
			i18n.t("settings:agent.instructions.title"),
			...available.map(({ status, items }) =>
				i18n.t(`settings:agent.instructions.status.${status}`, {
					count: items.length,
				}),
			),
		].join(" · "),
		{
			id: "vault-instructions",
			actionLabel: i18n.t("settings:agent.instructions.review"),
			onAction: () => {
				if (matchesVault(getVaultPath(), path)) openSettingsWindow("agent");
			},
		},
	);
	localStorage.setItem(key, targets);
}
