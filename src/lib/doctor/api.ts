import {
	type AgentAcpDiagnostic_Serialize,
	type AliasRepairCandidate_Serialize,
	commands,
	type DoctorIssue_Serialize,
	type DoctorReport_Serialize,
	type DoctorVaultState,
	type DuplicateRepairResult,
	type NetworkDoctorReport_Serialize,
	type NetworkEndpointDiagnostic_Serialize,
	type NodeInstallHint,
	type VisualMarkCandidate,
	type WikiCheckIssue_Serialize,
	type WikilinkRepairPlan_Serialize,
	type WikilinkRepairResidual_Serialize,
	type WikilinkRepairSuggestion_Serialize,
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

/** Read models come straight from the generated wire contract. */
export type DoctorIssue = DoctorIssue_Serialize;
export type AgentAcpDiagnostic = AgentAcpDiagnostic_Serialize;
export type AliasRepairCandidate = AliasRepairCandidate_Serialize;
export type WikiCheckIssue = WikiCheckIssue_Serialize;
export type { VisualMarkCandidate };
export type DoctorReport = DoctorReport_Serialize;
export type WikilinkRepairSuggestion = WikilinkRepairSuggestion_Serialize;
export type WikilinkRepairResidual = WikilinkRepairResidual_Serialize;
export type WikilinkRepairPlan = WikilinkRepairPlan_Serialize;
export type { DoctorVaultState, DuplicateRepairResult };
export type NetworkEndpointDiagnostic = NetworkEndpointDiagnostic_Serialize;
export type NetworkDoctorReport = NetworkDoctorReport_Serialize;
export type { NetworkStatus } from "@/generated/bindings";

type AliasRepairChange = {
	path: string;
	titleAlias: string;
	shortAlias: string;
	expectedHash: string;
};

type WikilinkRepairChange = {
	source: string;
	rangeStart: number;
	rangeEnd: number;
	expected: string;
	replacement: string;
	expectedHash: string;
};

type VisualMarkRepairChange = {
	path: string;
};

export function doctorCheck(vaultPath: string): Promise<DoctorReport> {
	return callCommand(() => commands.doctorCheck({ vaultPath }));
}

export function doctorCheckHost(): Promise<HostDoctorReport> {
	return callCommand(() => commands.doctorCheckHost());
}

/** One-click install of Node.js via the host package manager, then re-probe. */
export function doctorInstallNode(taskId?: string): Promise<NodeInstallResult> {
	return callCommand(() => commands.doctorInstallNode(taskId ?? null));
}

/** Re-probe every registered Agent over ACP; may take up to ~30s per agent. */
export function doctorCheckAgents(): Promise<AgentAcpDiagnostic[]> {
	return callCommand(() => commands.doctorCheckAgents());
}

/** Open a trusted template-owned CLI login command in a confirm-to-run terminal. */
export async function doctorOpenAgentLoginTerminal(
	templateId: string,
): Promise<void> {
	await callCommand(() => commands.doctorOpenAgentLoginTerminal(templateId));
}

/** Probe network connectivity to paper sources and common hosts. */
export function doctorCheckNetwork(): Promise<NetworkDoctorReport> {
	return callCommand(() => commands.doctorCheckNetwork());
}

export function doctorApplyAliases(
	vaultPath: string,
	changes: AliasRepairChange[],
): Promise<{ updatedPaths: string[] }> {
	return callCommand(() => commands.doctorApplyAliases({ vaultPath, changes }));
}

/** Persist ignore/restore for paper-alias candidates (vault `.agentero/doctor.json`). */
export function doctorIgnoreAliases(
	vaultPath: string,
	paths: string[],
	ignore: boolean,
): Promise<DoctorVaultState> {
	return callCommand(() =>
		commands.doctorIgnoreAliases({ vaultPath, paths, ignore }),
	);
}

export function doctorPlanWikilinks(
	vaultPath: string,
): Promise<WikilinkRepairPlan> {
	return callCommand(() => commands.doctorPlanWikilinks({ vaultPath }));
}

export function doctorApplyWikilinks(
	vaultPath: string,
	changes: WikilinkRepairChange[],
): Promise<{ updatedPaths: string[] }> {
	return callCommand(() =>
		commands.doctorApplyWikilinks({ vaultPath, changes }),
	);
}

export async function doctorSetDirtyPaths(
	vaultPath: string,
	dirtyPaths: string[],
): Promise<void> {
	await callCommand(() =>
		commands.doctorSetDirtyPaths({ vaultPath, dirtyPaths }),
	);
}

export function doctorApplyVisualMarks(
	vaultPath: string,
	changes: VisualMarkRepairChange[],
): Promise<{ updatedPaths: string[] }> {
	return callCommand(() =>
		commands.doctorApplyVisualMarks({ vaultPath, changes }),
	);
}

export function doctorFixCatalogDuplicates(
	vaultPath: string,
): Promise<DuplicateRepairResult> {
	return callCommand(() => commands.doctorFixCatalogDuplicates({ vaultPath }));
}
