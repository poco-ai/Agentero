import { CloudDownload, FolderPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChoiceCard } from "@/components/onboarding/choice-card";
import { CloudVaultRestoreCard } from "@/components/shell/cloud-vault-restore-card";
import { accountSurfaceEnabled } from "@/features/account/visibility";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { useAccountCloudVaults } from "@/lib/sync/cloud-vaults";

export function VaultChoiceStep({
	onCreate,
	onRestoreCloudVault,
}: {
	onCreate: () => void;
	onRestoreCloudVault?: (dir: string) => void;
}) {
	const { t } = useTranslation("onboarding");
	const {
		signedIn,
		loading,
		vaults,
		refresh: refreshCloudVaults,
	} = useAccountCloudVaults(accountSurfaceEnabled);
	const [showCloudList, setShowCloudList] = useState(false);
	const [openAfterSignIn, setOpenAfterSignIn] = useState(false);

	useEffect(() => {
		if (signedIn && openAfterSignIn) {
			setShowCloudList(true);
			setOpenAfterSignIn(false);
		}
	}, [signedIn, openAfterSignIn]);

	if (!accountSurfaceEnabled) {
		return (
			<div className="flex justify-center">
				<ChoiceCard
					icon={<FolderPlus className="size-5 text-muted-foreground" />}
					title={t("vault.create")}
					description={t("vault.createDesc")}
					onClick={onCreate}
				/>
			</div>
		);
	}

	const onClickCloudCard = () => {
		if (!signedIn) {
			setOpenAfterSignIn(true);
			openSettingsWindow("account");
			return;
		}
		setShowCloudList((prev) => !prev);
	};

	return (
		<div className="space-y-4">
			<div className="grid gap-3 sm:grid-cols-2">
				<ChoiceCard
					icon={<FolderPlus className="size-5 text-muted-foreground" />}
					title={t("vault.create")}
					description={t("vault.createDesc")}
					onClick={onCreate}
				/>
				<ChoiceCard
					icon={<CloudDownload className="size-5 text-muted-foreground" />}
					title={t("vault.restoreCloud")}
					description={t("vault.restoreCloudDesc")}
					selected={signedIn && showCloudList}
					onClick={onClickCloudCard}
				/>
			</div>

			{signedIn && showCloudList ? (
				<CloudVaultRestoreCard
					vaults={vaults}
					loading={loading}
					showEmpty
					listClassName="max-h-40"
					className="rounded-xl shadow-none"
					onRefresh={refreshCloudVaults}
					onRestored={onRestoreCloudVault}
				/>
			) : null}
		</div>
	);
}
