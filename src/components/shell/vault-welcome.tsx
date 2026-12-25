import {
	FolderOpen,
	FolderPlus,
	Server,
	Trash2,
	UserRound,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { SiZotero } from "react-icons/si";
import {
	type OpenRemoteVaultArgs,
	RemoteVaultDialog,
} from "@/components/dialogs/remote-vault-dialog";
import { CloudVaultRestoreCard } from "@/components/shell/cloud-vault-restore-card";
import { Button } from "@/components/ui/button";
import { useAccountCloudVaults } from "@/hooks/use-cloud-vaults";
import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { displayPath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { vaultDisplayName } from "@/lib/vault";
import {
	getRecentRemoteVaults,
	type RecentRemoteVault,
	removeRecentRemoteVault,
} from "@/lib/vault/remote/remote-vault";

function RecentRow({
	title,
	subtitle,
	disabled,
	onOpen,
	onRemove,
	removeAria,
	leading,
	badge,
}: {
	title: string;
	subtitle: string;
	disabled?: boolean;
	onOpen: () => void;
	onRemove: () => void;
	removeAria: string;
	leading?: ReactNode;
	badge?: ReactNode;
}) {
	return (
		<li className="group flex items-stretch">
			<button
				type="button"
				disabled={disabled}
				onClick={onOpen}
				className="apple-press flex min-w-0 flex-1 flex-col items-start gap-0.5 px-3 py-2.5 text-left transition-colors hover:bg-muted/60 disabled:opacity-50"
			>
				<span className="flex w-full items-center gap-1.5 truncate font-medium text-sm">
					{leading}
					<span className="truncate">{title}</span>
					{badge}
				</span>
				<span
					className="w-full truncate text-caption text-muted-foreground"
					title={subtitle}
				>
					{subtitle}
				</span>
			</button>
			<button
				type="button"
				disabled={disabled}
				aria-label={removeAria}
				title={removeAria}
				onClick={(e) => {
					e.stopPropagation();
					onRemove();
				}}
				className="flex shrink-0 items-center px-2.5 text-muted-foreground opacity-0 transition-opacity hover:bg-muted/60 hover:text-destructive group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-50"
			>
				<Trash2 className="size-3.5" />
			</button>
		</li>
	);
}

export function VaultWelcome({
	recentVaults,
	busy,
	onOpenVault,
	onOpenRemoteVault,
	onCreateVault,
	onMigrateZotero,
	onOpenRecent,
	onRemoveRecent,
	onOpenRestoredVault,
	className,
}: {
	recentVaults: string[];
	busy?: boolean;
	onOpenVault: () => void;
	/** Connect via SSH/SFTP (host, optional user, remote path). */
	onOpenRemoteVault: (args: OpenRemoteVaultArgs) => void | Promise<void>;
	onCreateVault: () => void;
	onMigrateZotero: () => void;
	onOpenRecent: (path: string) => void;
	onRemoveRecent: (path: string) => void;
	onOpenRestoredVault?: (path: string) => void | Promise<void>;
	className?: string;
}) {
	const { t } = useTranslation(["app", "sidebar", "settings"]);
	const [remoteOpen, setRemoteOpen] = useState(false);
	const [connecting, setConnecting] = useState(false);
	const [recentRemotes, setRecentRemotes] = useState<RecentRemoteVault[]>(() =>
		getRecentRemoteVaults(),
	);
	const {
		signedIn,
		loading: cloudLoading,
		vaults: cloudVaults,
		refresh: refreshCloudVaults,
	} = useAccountCloudVaults(accountSurfaceEnabled);
	const [restoringCloud, setRestoringCloud] = useState(false);

	const runRemoteConnect = async (args: OpenRemoteVaultArgs) => {
		setConnecting(true);
		try {
			await onOpenRemoteVault(args);
			setRecentRemotes(getRecentRemoteVaults());
		} finally {
			setConnecting(false);
		}
	};

	const actionBusy = Boolean(busy) || restoringCloud;
	const showCloudCard = signedIn && (cloudLoading || cloudVaults.length > 0);
	const hasRecent = recentVaults.length > 0 || recentRemotes.length > 0;

	return (
		<div
			className={cn(
				"agentero-scroll flex min-h-0 flex-1 select-none flex-col items-center justify-center bg-muted/20 p-8",
				className,
			)}
		>
			<div className="flex w-full max-w-lg flex-col gap-6">
				{accountSurfaceEnabled ? (
					<Button
						variant="ghost"
						className="self-center"
						onClick={() => openSettingsWindow("account")}
					>
						<UserRound className="size-4" />
						{t("settings:nav.account")}
					</Button>
				) : null}
				<div className="mx-auto flex size-12 items-center justify-center rounded-(--radius-card) bg-card shadow-raised ring-1 ring-(--hairline-ring)">
					<FolderOpen className="size-6 text-muted-foreground" />
				</div>

				<div className="flex flex-wrap items-center justify-center gap-2">
					<Button
						type="button"
						variant="default"
						size="sm"
						disabled={actionBusy}
						onClick={onCreateVault}
					>
						<FolderPlus className="size-3.5" />
						{t("app:vault.createVaultButton")}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={actionBusy}
						onClick={onOpenVault}
					>
						<FolderOpen className="size-3.5" />
						{t("app:vault.openVaultButton")}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={actionBusy}
						onClick={() => setRemoteOpen(true)}
					>
						<Server className="size-3.5" />
						{t("app:vault.openRemoteVaultButton")}
					</Button>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={actionBusy}
						onClick={onMigrateZotero}
					>
						<SiZotero className="size-3.5 text-[#CC2936]" />
						{t("sidebar:zoteroMigrate.button")}
					</Button>
				</div>

				{hasRecent ? (
					<div className="overflow-hidden rounded-(--radius-card) bg-card shadow-raised ring-1 ring-(--hairline-ring)">
						<div className="border-(--hairline) border-b px-3.5 py-2">
							<p className="font-medium text-muted-foreground text-xs">
								{t("vault.recentTitle")}
							</p>
						</div>
						<ul className="max-h-56 divide-y divide-(--hairline) overflow-y-auto">
							{recentRemotes.map((entry) => {
								const key = `${entry.host}\0${entry.user ?? ""}\0${entry.remotePath}`;
								const name = entry.label || entry.remotePath;
								return (
									<RecentRow
										key={key}
										disabled={actionBusy || connecting}
										title={name}
										leading={
											<Server className="size-3 shrink-0 text-muted-foreground" />
										}
										badge={
											<span className="shrink-0 rounded-(--radius-chip) bg-muted px-1.5 py-0.5 font-medium text-micro text-muted-foreground">
												{t("app:vault.remoteBadge")}
											</span>
										}
										subtitle={`${entry.host}:${entry.remotePath}`}
										onOpen={() =>
											void runRemoteConnect({
												host:
													entry.user && !entry.host.includes("@")
														? `${entry.user}@${entry.host}`
														: entry.host,
												remotePath: entry.remotePath,
											})
										}
										onRemove={() => {
											removeRecentRemoteVault(entry);
											setRecentRemotes(getRecentRemoteVaults());
										}}
										removeAria={t("vault.removeRecent", { name })}
									/>
								);
							})}
							{recentVaults.map((path) => {
								const name = vaultDisplayName(path);
								return (
									<RecentRow
										key={path}
										disabled={actionBusy}
										title={name}
										subtitle={displayPath(path)}
										onOpen={() => onOpenRecent(path)}
										onRemove={() => onRemoveRecent(path)}
										removeAria={t("vault.removeRecent", { name })}
									/>
								);
							})}
						</ul>
					</div>
				) : !showCloudCard ? (
					<p className="text-center text-muted-foreground text-sm">
						{t("vault.recentEmpty")}
					</p>
				) : null}

				{showCloudCard ? (
					<CloudVaultRestoreCard
						vaults={cloudVaults}
						loading={cloudLoading}
						disabled={Boolean(busy)}
						onRefresh={refreshCloudVaults}
						onRestored={onOpenRestoredVault}
						onRestoringChange={setRestoringCloud}
					/>
				) : null}
			</div>

			<RemoteVaultDialog
				open={remoteOpen}
				onOpenChange={setRemoteOpen}
				busy={busy || connecting}
				onConnect={runRemoteConnect}
			/>
		</div>
	);
}
