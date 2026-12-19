import {
	commands,
	type InstructionAction,
	type InstructionPackage,
	type InstructionPlan,
} from "@/generated/bindings";
import i18n from "@/i18n";
import { callCommand } from "@/lib/platform/ipc";
import { notifyAction, notifySuccess } from "@/lib/platform/notify";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { getVaultPath } from "@/lib/vault/store";

const instructionStatuses = [
	"update",
	"new",
	"modified",
	"blocked",
	"removed",
	"missing",
	"skipped",
	"unmanaged",
	"current",
] as const;

export function instructionGroups(packages: InstructionPackage[]) {
	const groups = new Map<string, InstructionPackage[]>();
	for (const pkg of packages) {
		// Keep unknown statuses visible without offering unsafe actions.
		const status =
			instructionStatuses.find((s) => s === pkg.status) ?? "blocked";
		const group = groups.get(status) ?? [];
		group.push(pkg);
		groups.set(status, group);
	}
	return instructionStatuses.flatMap((status) => {
		const items = groups.get(status);
		return items ? [{ status, items }] : [];
	});
}

export function vaultInstructions(
	path: string,
	action: InstructionAction,
	plan?: InstructionPlan,
	ids: string[] = [],
) {
	return callCommand(() =>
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
				if (getVaultPath() === path) openSettingsWindow("agent");
			},
		},
	);
	localStorage.setItem(key, targets);
}
