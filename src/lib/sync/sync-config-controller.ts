/**
 * Pure non-React controller helpers for vault sync configuration:
 * backend option filtering, vault selection, draft normalization, dirty checks,
 * mirror target matching, error classification, and status derivation.
 */

import { accountSurfaceEnabled } from "@/lib/account/visibility";
import type { ApiError } from "@/lib/platform/ipc";
import { errorMessage } from "@/lib/platform/notify";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import {
	emptySyncConfig,
	type SyncBackendConfig,
	type SyncStatus,
} from "@/lib/sync/api";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getRecentVaults } from "@/lib/vault/session";

export const ALL_BACKEND_OPTIONS = [
	{ value: "agentero", labelKey: "sync.backendAgentero" },
	{ value: "s3", labelKey: "sync.backendS3" },
	{ value: "webdav", labelKey: "sync.backendWebdav" },
	{ value: "git", labelKey: "sync.backendGit" },
] as const;

/** Ordinary builds hide the account backend along with all sign-in UI. */
export const BACKEND_OPTIONS = ALL_BACKEND_OPTIONS.filter(
	(option) => option.value !== "agentero" || accountSurfaceEnabled,
);

/** Dismissing the conditional-writes notice is a permanent, device-local choice. */
export const DEGRADED_NOTICE_DISMISSED_KEY =
	STORAGE_KEYS.syncDegradedNoticeDismissed;

export function defaultSyncConfig(): SyncBackendConfig {
	return emptySyncConfig(accountSurfaceEnabled ? "agentero" : "s3");
}

/** Hide a stored account binding from builds without the account surface. */
export function visibleSyncStatus(status: SyncStatus): SyncStatus {
	if (accountSurfaceEnabled || status.config?.backend !== "agentero") {
		return status;
	}
	return { ...status, configured: false, config: undefined };
}

/** Local Vaults this pane can edit: the opener plus the shared MRU list. */
export function localVaultChoices(primary: string | null): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const candidate of [primary, ...getRecentVaults()]) {
		if (!candidate || isRemoteVaultHandle(candidate)) continue;
		const key = candidate.replace(/[\\/]+$/, "");
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(candidate);
	}
	return out;
}

/** Whether an S3 config carries non-default advanced fields (region/prefix/path-style/user-agent/pacing). */
export function hasCustomS3AdvancedOptions(config: SyncBackendConfig): boolean {
	return (
		config.backend === "s3" &&
		(config.region !== "us-east-1" ||
			config.prefix !== "" ||
			!config.forcePathStyle ||
			config.userAgent.trim() !== "" ||
			(config.minRequestIntervalMs ?? 0) > 0)
	);
}

/** Whether the form or mirror list diverges from the saved status. */
export function hasSyncConfigChanged(
	form: SyncBackendConfig,
	mirrors: readonly SyncBackendConfig[],
	status: SyncStatus | null,
): boolean {
	return (
		JSON.stringify(form) !== JSON.stringify(status?.config) ||
		JSON.stringify(mirrors) !==
			JSON.stringify((status?.mirrors ?? []).map((mirror) => mirror.config))
	);
}

/** Whether the degraded-sync override toggle should be shown. */
export function shouldShowDegradedSyncToggle(
	form: SyncBackendConfig,
	status: SyncStatus | null,
): boolean {
	return Boolean(
		status?.configured &&
			status.config?.backend === form.backend &&
			(form.backend === "webdav" || form.backend === "s3") &&
			!form.conditionalWrites,
	);
}

/** Whether Agentero cloud sync is blocked by sign-in, quota, or missing org. */
export function isCloudSyncBlocked(
	form: SyncBackendConfig,
	cloudUsage: { signedIn?: boolean; limit?: number } | null | undefined,
	cloudSubject: "user" | "organization",
	activeOrgId: string,
): boolean {
	return (
		form.backend === "agentero" &&
		(!cloudUsage?.signedIn ||
			cloudUsage.limit === 0 ||
			(cloudSubject === "organization" && !activeOrgId))
	);
}

/**
 * True when two bindings point at the same mirror store (compare like
 * `remote_identity` does: backend + address + account, never secrets).
 */
export function sameMirrorTarget(
	a: SyncBackendConfig,
	b: SyncBackendConfig,
): boolean {
	if (a.backend !== b.backend) return false;
	if (a.backend === "webdav") {
		return (
			a.webdavUrl.trim().replace(/\/+$/, "") ===
				b.webdavUrl.trim().replace(/\/+$/, "") &&
			a.webdavUsername.trim() === b.webdavUsername.trim()
		);
	}
	if (a.backend === "git") {
		return (
			a.gitRemote.trim() === b.gitRemote.trim() &&
			a.gitBranch.trim() === b.gitBranch.trim()
		);
	}
	if (a.backend === "s3") {
		return (
			a.endpoint.trim() === b.endpoint.trim() &&
			a.bucket.trim() === b.bucket.trim() &&
			a.prefix.trim() === b.prefix.trim() &&
			a.accessKey.trim() === b.accessKey.trim()
		);
	}
	return false;
}

export type ClassifiedSyncError = {
	stateError: string;
	toastTitle: string;
	toastDescription?: string;
};

/** Classify an IPC sync error into user-facing state + toast copy. */
export function classifySyncError(
	error: unknown,
	labels: {
		noConditionalWrites: string;
		gitAuthFailed: (detail: string) => string;
		gitTlsFailed: (detail: string) => string;
	},
): ClassifiedSyncError {
	const detail = errorMessage(error);
	const code = error instanceof Error ? (error as ApiError).code : undefined;
	if (code === "sync_no_conditional_writes") {
		return {
			stateError: detail,
			toastTitle: labels.noConditionalWrites,
			toastDescription: detail,
		};
	}
	const message =
		code === "git_auth_failed"
			? labels.gitAuthFailed(detail)
			: code === "git_tls_failed"
				? labels.gitTlsFailed(detail)
				: detail;
	return {
		stateError: message,
		toastTitle: message,
	};
}
