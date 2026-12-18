import { commands, type TerminalAppStatus } from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

export type { TerminalAppStatus };

/** Detect known external terminal apps installed on this machine. */
export function probeTerminalApps(): Promise<TerminalAppStatus[]> {
	return callCommand(() => commands.terminalAppsProbe());
}
