import i18n from "@/i18n";
import {
	commands,
	type InstructionAction,
	type InstructionPlan,
} from "@/lib/core/bindings";
import { callApiResult } from "@/lib/core/ipc";
import { notifyAction, notifySuccess } from "@/lib/core/notify";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { getVaultPath } from "@/lib/vault/store";

export function vaultInstructions(
	path: string,
	action: InstructionAction,
	plan?: InstructionPlan,
	ids: string[] = [],
) {
	return callApiResult(() =>
		commands.vaultInstructions(path, {
			action,
			ids,
			digest: plan?.digest ?? "",
		}),
	);
}

export async function checkInstructions(path: string) {
	const plan = await vaultInstructions(path, "on_open");
	if (getVaultPath() !== path) return;
	if (plan.changed.length > 0)
		notifySuccess(
			i18n.t("settings:agent.instructions.done", {
				names: plan.changed.join(", "),
			}),
		);
	const updates = plan.packages.filter(
		(p) => p.status === "update" || p.status === "new",
	);
	if (!updates.length) return;
	const key = `agentero-instructions::${path}`;
	const targets = updates.map((p) => p.target).join(",");
	if (localStorage.getItem(key) === targets) return;
	notifyAction(
		i18n.t("settings:agent.instructions.available", { count: updates.length }),
		{
			id: "vault-instructions",
			actionLabel: i18n.t("settings:agent.instructions.review"),
			onAction: () => {
				if (getVaultPath() === path) openSettingsWindow("agent");
			},
		},
	);
	localStorage.setItem(key, targets);
}
