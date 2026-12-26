/**
 * Vault cloud sync (S3-compatible / WebDAV) — Host command wrappers.
 * Host implementation: `src-tauri/src/integration/sync/commands.rs`.
 */

import {
	commands,
	type SyncBackendConfig as SyncBackendConfigWire,
	type SyncMirrorEvent_Deserialize,
	type SyncProgressEvent as SyncProgressEventWire,
	type SyncStateEvent_Deserialize,
	type SyncStatus_Serialize,
} from "@/generated/bindings";
import { callCommand } from "@/lib/platform/ipc";

/**
 * Which bulky paper assets take part in sync. Notes, metadata sidecars,
 * marks and embedded images always sync — they are small and irreplaceable,
 * while PDFs / LaTeX sources can be re-fetched from their upstream source.
 */
export type SyncScope = {
	pdf: boolean;
	source: boolean;
	attachments: boolean;
	/** Finished translation PDFs. Missing on older configs means off. */
	translation: boolean;
	/** Layout-extracted PNG crops under `images/{figures,tables,algorithms,formulas}/`. */
	images: boolean;
};

/** Storage backend discriminator; legacy configs without one are S3. */
export type SyncBackendKind = "s3" | "webdav" | "git" | "agentero";

export type SyncBackendConfig = {
	backend: SyncBackendKind;
	endpoint: string;
	region: string;
	bucket: string;
	prefix: string;
	accessKey: string;
	/** Masked (`***`) on the way out; send the mask back to keep the secret. */
	secretKey: string;
	forcePathStyle: boolean;
	/** Optional custom HTTP User-Agent for S3 gateways with a client allowlist. */
	userAgent: string;
	/** Minimum interval (ms) between S3 requests; unset or 0 disables pacing. */
	minRequestIntervalMs?: number;
	/** WebDAV server directory, e.g. `https://dav.jianguoyun.com/dav/agentero/`. */
	webdavUrl: string;
	webdavUsername: string;
	/** Masked like the S3 secret key. */
	webdavPassword: string;
	/** Git remote URL or local path; credentials come from system Git. */
	gitRemote: string;
	/** Branch synced by the Git backend (default `main`). */
	gitBranch: string;
	/** Allow a non-loopback `http://` remote. The token travels in cleartext. */
	gitAllowInsecureHttp: boolean;
	/** Absolute PEM CA path for a self-signed HTTPS remote. Empty uses the system store. */
	gitSslCaInfo: string;
	/** `user` or `organization` for official cloud sync. */
	agenteroSubject: "user" | "organization";
	/** Organization id when `agenteroSubject` is `organization`. */
	agenteroOrgId: string;
	/** API origin. Empty until the host fills the signed-in origin. */
	agenteroApi: string;
	/** Background sync: on open, after 30s quiet, and every intervalMinutes. */
	autoSync: boolean;
	intervalMinutes: number;
	/** Detected on connect: false when the backend rejects conditional PUTs. */
	conditionalWrites: boolean;
	/** Per-device opt-in for S3-compatible storage and WebDAV without conditional
	 * writes. Off by default; every device must enable it. */
	allowDegradedSync: boolean;
	/** Sync scope for bulky paper assets. Translations default off. */
	scope: SyncScope;
};

export type SyncMirrorStatus = {
	config: SyncBackendConfig;
	lastSyncAt?: string;
	lastVersion: number;
	lastError?: string;
};

export type SyncStatus = {
	configured: boolean;
	config?: SyncBackendConfig;
	running: boolean;
	lastSyncAt?: string;
	lastVersion: number;
	/** Read-only mirrors in configuration order. */
	mirrors: SyncMirrorStatus[];
};

export type SyncOutcome = {
	version: number;
	uploaded: number;
	downloaded: number;
	deletedLocal: number;
	removedRemote: number;
	conflictCopies: string[];
};

/** `sync:state` payload comes straight from the generated wire contract. */
export type SyncStateEvent = SyncStateEvent_Deserialize;

/** `sync:mirror` payload: one event per mirror pass (started → published | error). */
export type SyncMirrorEvent = SyncMirrorEvent_Deserialize;

export type SyncMirrorPhase = "started" | "published" | "error";

export function isSyncMirrorPhase(value: string): value is SyncMirrorPhase {
	return value === "started" || value === "published" || value === "error";
}

/** `sync:progress` phases; the wire payload types `phase` as a plain string. */
export type SyncPhase = "scan" | "pull" | "download" | "upload" | "finalize";

export type SyncProgressEvent = SyncProgressEventWire;

const SYNC_PHASES: readonly string[] = [
	"scan",
	"pull",
	"download",
	"upload",
	"finalize",
];

export function isSyncProgressPhase(phase: string): phase is SyncPhase {
	return SYNC_PHASES.includes(phase);
}

export const emptySyncConfig = (
	backend: SyncBackendKind = "agentero",
): SyncBackendConfig => ({
	backend,
	endpoint: "",
	region: "us-east-1",
	bucket: "",
	prefix: "",
	accessKey: "",
	secretKey: "",
	forcePathStyle: true,
	userAgent: "",
	minRequestIntervalMs: undefined,
	webdavUrl: "",
	webdavUsername: "",
	webdavPassword: "",
	gitRemote: "",
	gitBranch: "main",
	gitAllowInsecureHttp: false,
	gitSslCaInfo: "",
	agenteroSubject: "user",
	agenteroOrgId: "",
	agenteroApi: "",
	autoSync: true,
	intervalMinutes: 30,
	conditionalWrites: true,
	allowDegradedSync: false,
	scope: {
		pdf: true,
		source: true,
		attachments: true,
		translation: false,
		images: true,
	},
});

/** Interval choices shared with the Host (`config::INTERVAL_CHOICES`). */
export const SYNC_INTERVAL_CHOICES = [15, 30, 60];

/** Local disk usage per bulky-asset category (bytes). */
export type SyncScopeSizes = {
	pdf: number;
	source: number;
	attachments: number;
	translation: number;
	images: number;
};

/** Fold the generated wire status into the local all-fields-present shape. */
function statusFromWire(status: SyncStatus_Serialize): SyncStatus {
	const config = status.config;
	return {
		configured: status.configured,
		config: config ? configFromWire(config) : undefined,
		running: status.running,
		lastSyncAt: status.lastSyncAt ?? undefined,
		lastVersion: status.lastVersion,
		mirrors: (status.mirrors ?? []).map((mirror) => ({
			config: configFromWire(mirror.config),
			lastSyncAt: mirror.lastSyncAt ?? undefined,
			lastVersion: mirror.lastVersion,
			lastError: mirror.lastError ?? undefined,
		})),
	};
}

function configFromWire(config: SyncBackendConfigWire): SyncBackendConfig {
	return {
		backend: (config.backend as SyncBackendKind | undefined) ?? "s3",
		endpoint: config.endpoint ?? "",
		region: config.region ?? "us-east-1",
		bucket: config.bucket ?? "",
		prefix: config.prefix ?? "",
		accessKey: config.accessKey ?? "",
		secretKey: config.secretKey ?? "",
		forcePathStyle: config.forcePathStyle ?? true,
		userAgent: config.userAgent ?? "",
		minRequestIntervalMs:
			config.minRequestIntervalMs && config.minRequestIntervalMs > 0
				? config.minRequestIntervalMs
				: undefined,
		webdavUrl: config.webdavUrl ?? "",
		webdavUsername: config.webdavUsername ?? "",
		webdavPassword: config.webdavPassword ?? "",
		gitRemote: config.gitRemote ?? "",
		gitBranch: config.gitBranch ?? "main",
		gitAllowInsecureHttp: config.gitAllowInsecureHttp ?? false,
		gitSslCaInfo: config.gitSslCaInfo ?? "",
		agenteroSubject:
			config.agenteroSubject === "organization" ? "organization" : "user",
		agenteroOrgId: config.agenteroOrgId ?? "",
		agenteroApi: config.agenteroApi ?? "",
		autoSync: config.autoSync ?? true,
		intervalMinutes: config.intervalMinutes ?? 30,
		conditionalWrites: config.conditionalWrites ?? true,
		allowDegradedSync: config.allowDegradedSync ?? false,
		scope: {
			pdf: config.scope?.pdf ?? true,
			source: config.scope?.source ?? true,
			attachments: config.scope?.attachments ?? true,
			translation: config.scope?.translation ?? false,
			images: config.scope?.images ?? true,
		},
	};
}

export async function syncGetStatus(vaultPath: string): Promise<SyncStatus> {
	return statusFromWire(
		await callCommand(() => commands.syncGetStatus({ vaultPath })),
	);
}

export function syncScopeSizes(vaultPath: string): Promise<SyncScopeSizes> {
	return callCommand(() => commands.syncScopeSizes({ vaultPath }));
}

export async function syncConfigure(
	vaultPath: string,
	config: SyncBackendConfig,
	mirrors: SyncBackendConfig[] = [],
): Promise<SyncStatus> {
	return statusFromWire(
		await callCommand(() =>
			commands.syncConfigure({ vaultPath, config, mirrors }),
		),
	);
}

export async function syncDisconnect(vaultPath: string): Promise<void> {
	await callCommand(() => commands.syncDisconnect({ vaultPath }));
}

export function syncNow(vaultPath: string): Promise<SyncOutcome> {
	return callCommand(() => commands.syncNow({ vaultPath }));
}

/** Which side wins a manual overwrite. */
export type SyncOverwriteDirection = "remoteToLocal" | "localToRemote";

/** Impact preview for the overwrite confirmation dialog (read-only). */
export type SyncOverwritePreview = {
	willDeleteLocal: number;
	willDownload: number;
	willRemoveRemote: number;
	willUpload: number;
	remoteVersion: number;
};

export function syncOverwritePreview(
	vaultPath: string,
	direction: SyncOverwriteDirection,
): Promise<SyncOverwritePreview> {
	return callCommand(() =>
		commands.syncOverwritePreview({ vaultPath, direction }),
	);
}

/** Destructive manual overwrite; the UI confirms with a preview first. */
export function syncOverwrite(
	vaultPath: string,
	direction: SyncOverwriteDirection,
): Promise<SyncOutcome> {
	return callCommand(() => commands.syncOverwrite({ vaultPath, direction }));
}

export type SyncCloudUsage = {
	signedIn: boolean;
	used: number;
	limit: number;
	tier: string;
	planKey: string;
};

export function syncCloudUsage(
	subject: "user" | "organization",
	orgId?: string,
): Promise<SyncCloudUsage> {
	return callCommand(() =>
		commands.syncCloudUsage({ subject, orgId: orgId ?? null }),
	);
}

/** One vault already registered under the signed-in subject. */
export type SyncCloudVault = {
	/** Server row id (web browsing); pairing uses `vaultId`. */
	id: string;
	/** Pairing key: the client-side `.agentero/vault.json` UUID. */
	vaultId: string;
	name: string;
	updatedAt: string;
	/** True when the listed local vault's identity already pairs with it. */
	matched: boolean;
};

/** Cloud vaults of the signed-in subject; empty when not signed in. */
export function syncListCloudVaults(
	vaultPath: string | null,
	subject: "user" | "organization",
	orgId?: string,
): Promise<SyncCloudVault[]> {
	return callCommand(() =>
		commands.syncListCloudVaults({
			vaultPath: vaultPath ?? null,
			subject,
			orgId: orgId ?? null,
		}),
	);
}

/**
 * Rebind the local vault onto an existing cloud vault (adopt its identity,
 * drop the previous binding and local sync state). Follow up with
 * {@link syncNow} for the first merge pass.
 */
export async function syncJoinCloudVault(
	vaultPath: string,
	vaultId: string,
	subject: "user" | "organization",
	orgId?: string,
): Promise<SyncStatus> {
	return statusFromWire(
		await callCommand(() =>
			commands.syncJoinCloudVault({
				vaultPath,
				vaultId,
				subject,
				orgId: orgId ?? null,
			}),
		),
	);
}
