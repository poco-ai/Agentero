import {
	commands,
	type InstructionAction,
	type InstructionPackage,
	type InstructionPlan,
} from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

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
