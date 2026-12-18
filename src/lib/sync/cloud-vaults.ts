import { events } from "@/generated/bindings";
import i18n from "@/i18n";
import { displayPath, normalizePath } from "@/lib/core/path";
import { isWindows } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import { notifySuccess } from "@/lib/shell/notify";
import {
	isSyncProgressPhase,
	type SyncCloudVault,
	type SyncOutcome,
	type SyncProgressEvent,
	syncJoinCloudVault,
	syncListCloudVaults,
	syncNow,
} from "@/lib/sync/api";
import { ensureVault, pickCreateVaultDirectory } from "@/lib/vault/pick";
import { rememberRecentVault } from "@/lib/vault/session";

export type CloudVaultItem = SyncCloudVault & {
	subject: "user" | "organization";
	orgId?: string;
};

function vaultMatchKey(path: string): string {
	const normalized = normalizePath(displayPath(path.trim()));
	return isWindows() ? normalized.toLowerCase() : normalized;
}

/**
 * List personal (and active team, if any) cloud vaults without requiring a
 * local vault to be open.
 */
export async function listAccountCloudVaults(
	activeOrgId: string,
): Promise<CloudVaultItem[]> {
	const personalPromise = syncListCloudVaults(null, "user").then((items) =>
		items.map((item) => ({ ...item, subject: "user" as const })),
	);
	if (!activeOrgId) {
		return personalPromise;
	}
	const [personalResult, teamResult] = await Promise.allSettled([
		personalPromise,
		syncListCloudVaults(null, "organization", activeOrgId).then((items) =>
			items.map((item) => ({
				...item,
				subject: "organization" as const,
				orgId: activeOrgId,
			})),
		),
	]);
	if (
		personalResult.status === "rejected" &&
		teamResult.status === "rejected"
	) {
		throw personalResult.reason;
	}
	return [
		...(personalResult.status === "fulfilled" ? personalResult.value : []),
		...(teamResult.status === "fulfilled" ? teamResult.value : []),
	];
}

/**
 * Download a cloud vault into a newly picked local directory: bind the cloud
 * vault identity first, pull cloud files before local scaffold runs so bundled
 * onboarding notes are not generated on top of an existing vault, then ensure
 * local folders/catalog.
 */
export async function restoreCloudVault(args: {
	vaultId: string;
	subject: "user" | "organization";
	orgId?: string;
	onBound?: (dir: string) => void;
	onProgress?: (progress: SyncProgressEvent) => void;
}): Promise<{ dir: string; outcome: SyncOutcome } | null> {
	const dir = await pickCreateVaultDirectory(
		i18n.t("settings:sync.downloadDialogTitle"),
	);
	if (!dir) return null;

	await syncJoinCloudVault(dir, args.vaultId, args.subject, args.orgId);
	rememberRecentVault(dir);
	args.onBound?.(dir);

	const targetKey = vaultMatchKey(dir);
	const offProgress = args.onProgress
		? toSafeDisposer(
				events.syncProgress.listen((event) => {
					const { vaultPath, phase } = event.payload;
					if (
						vaultMatchKey(vaultPath) === targetKey &&
						isSyncProgressPhase(phase)
					) {
						args.onProgress?.(event.payload);
					}
				}),
			)
		: null;

	let outcome: SyncOutcome;
	try {
		outcome = await syncNow(dir);
	} finally {
		offProgress?.();
	}

	// Best-effort local runtime dirs / catalog.sqlite after remote files land.
	await ensureVault(dir, i18n.language);
	return { dir, outcome };
}

export function notifySyncOutcome(outcome: SyncOutcome): void {
	notifySuccess(
		i18n.t("settings:sync.done", {
			up: outcome.uploaded,
			down: outcome.downloaded,
		}),
	);
	if (outcome.conflictCopies.length > 0) {
		notifySuccess(
			i18n.t("settings:sync.conflicts", {
				count: outcome.conflictCopies.length,
			}),
		);
	}
}
