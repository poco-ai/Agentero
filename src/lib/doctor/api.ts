import {
	commands,
	type NetworkDoctorReport_Serialize,
	type NetworkEndpointDiagnostic_Serialize,
	type NodeInstallHint,
} from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

export type HostToolStatus = "available" | "missing" | "unusable";
export type HostToolDiagnostic = {
	status: HostToolStatus;
	resolvedPath?: string | null;
	version?: string | null;
	detail?: string | null;
};
export type HostDoctorReport = {
	node: HostToolDiagnostic;
	npm: HostToolDiagnostic;
	npmPrefix?: string | null;
};
export type NodeInstallOutcome = "installed" | "failed" | "no-package-manager";
/** Stable code for a failed install's follow-up; localized in the settings UI. */
export type { NodeInstallHint };
export type NodeInstallResult = {
	outcome: NodeInstallOutcome;
	installer?: string | null;
	error?: string | null;
	hint?: NodeInstallHint | null;
	report: HostDoctorReport;
};

export type NetworkEndpointDiagnostic = NetworkEndpointDiagnostic_Serialize;
export type NetworkDoctorReport = NetworkDoctorReport_Serialize;
export type { NetworkStatus } from "@/generated/bindings";

export function doctorCheckHost(): Promise<HostDoctorReport> {
	return callCommand(() => commands.doctorCheckHost());
}

/** One-click install of Node.js via the host package manager, then re-probe. */
export function doctorInstallNode(taskId?: string): Promise<NodeInstallResult> {
	return callCommand(() => commands.doctorInstallNode(taskId ?? null));
}

/** Probe network connectivity to paper sources and common hosts. */
export function doctorCheckNetwork(): Promise<NetworkDoctorReport> {
	return callCommand(() => commands.doctorCheckNetwork());
}
