import { CloudDownload, Link2, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatLocaleTimestamp } from "@/i18n";
import { cn } from "@/lib/core/utils";
import type { SyncCloudVault } from "@/lib/sync/api";

/**
 * Cloud vaults of the signed-in subject: link this vault to one, or
 * download one into a fresh local vault (new device / new machine).
 */
export function CloudVaultSection({
	vaults,
	loading,
	busy,
	onRefresh,
	onJoin,
	onDownload,
}: {
	vaults: SyncCloudVault[] | null;
	loading: boolean;
	busy: boolean;
	onRefresh: () => void;
	onJoin?: (vault: SyncCloudVault) => void;
	onDownload: (vault: SyncCloudVault) => void;
}) {
	const { t } = useTranslation("settings");
	return (
		<div className="border-t border-(--hairline) px-3.5 py-2.5">
			<div className="mb-1.5 flex items-center justify-between gap-2">
				<span className="text-muted-foreground text-xs">
					{t("sync.cloudVaults")}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					onClick={onRefresh}
					disabled={loading || busy}
					aria-label={t("sync.cloudVaultsRefresh")}
				>
					<RefreshCw
						className={cn("size-3.5", loading && "animate-spin")}
						aria-hidden
					/>
				</Button>
			</div>
			{vaults !== null && vaults.length === 0 ? (
				<p className="text-muted-foreground text-xs">
					{t("sync.cloudVaultsEmpty")}
				</p>
			) : (
				<ul className="-mx-3.5 divide-y divide-(--hairline)">
					{(vaults ?? []).map((vault) => (
						<li key={vault.id} className="flex items-center gap-2 px-3.5 py-2">
							<span className="min-w-0 flex-1">
								<span className="block truncate text-sm">{vault.name}</span>
								<span className="block truncate text-muted-foreground text-xs">
									{t("sync.cloudVaultUpdated", {
										time: formatLocaleTimestamp(vault.updatedAt),
									})}
								</span>
							</span>
							{onJoin ? (
								vault.matched ? (
									<span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
										<Link2 className="size-3.5" aria-hidden />
										{t("sync.cloudVaultMatched")}
									</span>
								) : (
									<Button
										type="button"
										variant="outline"
										size="sm"
										className="shrink-0"
										disabled={busy}
										onClick={() => onJoin(vault)}
									>
										<Link2 data-icon="inline-start" />
										{t("sync.joinVault")}
									</Button>
								)
							) : null}
							{onJoin ? (
								<Tooltip>
									<TooltipTrigger asChild>
										<Button
											type="button"
											variant="ghost"
											size="icon-sm"
											className="shrink-0"
											disabled={busy}
											aria-label={t("sync.downloadVault")}
											onClick={() => onDownload(vault)}
										>
											<CloudDownload className="size-3.5" aria-hidden />
										</Button>
									</TooltipTrigger>
									<TooltipContent side="bottom">
										{t("sync.downloadVault")}
									</TooltipContent>
								</Tooltip>
							) : (
								<Button
									type="button"
									variant="outline"
									size="sm"
									className="shrink-0"
									disabled={busy}
									onClick={() => onDownload(vault)}
								>
									<CloudDownload data-icon="inline-start" />
									{t("sync.downloadVault")}
								</Button>
							)}
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
