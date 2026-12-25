import { CloudDownload, LoaderCircle, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatLocaleTimestamp } from "@/i18n";
import { cn } from "@/lib/core/utils";
import { errorMessage, notifyError } from "@/lib/platform/notify";
import type { SyncProgressEvent } from "@/lib/sync/api";
import {
	type CloudVaultItem,
	notifySyncOutcome,
	restoreCloudVault,
} from "@/lib/sync/cloud-vaults";
import { syncPhaseDetail } from "@/lib/sync/progress";

/**
 * Compact list of cloud vaults with one-click download/restore and live sync
 * progress. Reused on the welcome screen and onboarding vault step.
 */
export function CloudVaultRestoreCard({
	vaults,
	loading,
	disabled,
	showEmpty = false,
	listClassName = "max-h-56",
	className,
	onRefresh,
	onRestored,
	onRestoringChange,
}: {
	vaults: CloudVaultItem[];
	loading: boolean;
	disabled?: boolean;
	showEmpty?: boolean;
	listClassName?: string;
	className?: string;
	onRefresh: () => void | Promise<void>;
	onRestored?: (dir: string) => void | Promise<void>;
	onRestoringChange?: (restoring: boolean) => void;
}) {
	const { t } = useTranslation("settings");
	const [restoringKey, setRestoringKey] = useState<string | null>(null);
	const [progress, setProgress] = useState<SyncProgressEvent | null>(null);

	const runRestore = async (vault: CloudVaultItem, key: string) => {
		setRestoringKey(key);
		setProgress(null);
		onRestoringChange?.(true);
		try {
			const result = await restoreCloudVault({
				vaultId: vault.vaultId,
				subject: vault.subject,
				orgId: vault.orgId,
				onProgress: setProgress,
			});
			if (!result) return;
			notifySyncOutcome(result.outcome);
			await onRestored?.(result.dir);
		} catch (error) {
			notifyError(errorMessage(error));
		} finally {
			setRestoringKey(null);
			setProgress(null);
			onRestoringChange?.(false);
		}
	};

	const busy = Boolean(disabled) || restoringKey !== null;

	return (
		<div
			className={cn(
				"overflow-hidden rounded-(--radius-card) bg-card shadow-raised ring-1 ring-(--hairline-ring)",
				className,
			)}
		>
			<div className="flex items-center justify-between gap-2 border-(--hairline) border-b px-3.5 py-2">
				<p className="font-medium text-muted-foreground text-xs">
					{t("sync.cloudVaults")}
				</p>
				<button
					type="button"
					disabled={loading || busy}
					aria-label={t("sync.cloudVaultsRefresh")}
					title={t("sync.cloudVaultsRefresh")}
					onClick={() => void onRefresh()}
					className="apple-press inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
				>
					<RefreshCw
						className={cn("size-3.5", loading && "animate-spin")}
						aria-hidden
					/>
				</button>
			</div>
			{showEmpty && !loading && vaults.length === 0 ? (
				<p className="px-3 py-3 text-muted-foreground text-xs">
					{t("sync.cloudVaultsEmpty")}
				</p>
			) : (
				<ul
					className={cn(
						"divide-y divide-(--hairline) overflow-y-auto",
						listClassName,
					)}
				>
					{vaults.map((vault) => {
						const key = `${vault.subject}:${vault.orgId ?? ""}:${vault.id}`;
						const restoring = restoringKey === key;
						const detail =
							restoring && progress ? syncPhaseDetail(progress) : undefined;
						const subtitle =
							detail ??
							t("sync.cloudVaultUpdated", {
								time: formatLocaleTimestamp(vault.updatedAt),
							});
						return (
							<li key={key}>
								<button
									type="button"
									disabled={busy}
									onClick={() => void runRestore(vault, key)}
									className="apple-press flex w-full min-w-0 flex-col items-start gap-0.5 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/60 disabled:opacity-50"
								>
									<span className="flex w-full items-center gap-1.5 truncate font-medium text-sm">
										{restoring ? (
											<LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
										) : (
											<CloudDownload className="size-3.5 shrink-0 text-muted-foreground" />
										)}
										<span className="truncate">{vault.name}</span>
										{vault.subject === "organization" ? (
											<span className="shrink-0 rounded-(--radius-chip) bg-muted px-1.5 py-0.5 font-medium text-micro text-muted-foreground">
												{t("sync.spaceTeam")}
											</span>
										) : null}
									</span>
									<span
										className="w-full truncate text-caption text-muted-foreground"
										title={subtitle}
									>
										{subtitle}
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
