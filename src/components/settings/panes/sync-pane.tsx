import {
	ArrowDownToLine,
	ArrowUpFromLine,
	ChevronRight,
	CircleQuestionMark,
	CloudUpload,
	Link2,
	LoaderCircle,
	TriangleAlert,
	Unplug,
	X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { onAuthenticated, onSignedOut } from "tauri-plugin-better-auth/client";
import {
	CloudUsageLine,
	useCloudUsage,
} from "@/components/settings/cloud-usage";
import { CloudVaultSection } from "@/components/settings/panes/sync/cloud-vault-section";
import { MirrorSection } from "@/components/settings/panes/sync/mirror-section";
import {
	GIT_PROVIDER_LINKS,
	SYNC_PROVIDER_LINKS,
	WEBDAV_PROVIDER_LINKS,
} from "@/components/settings/panes/sync/provider-links";
import {
	HelpLabel,
	PageTitle,
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { events } from "@/generated/bindings";
import { formatLocaleTimestamp } from "@/i18n";
import { authClient } from "@/lib/account/client";
import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { displayPath, matchesVault } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { formatBytes } from "@/lib/jobs/background-tasks";
import {
	errorMessage,
	notifyError,
	notifySuccess,
} from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import { readJsonStorage, writeJsonStorage } from "@/lib/platform/storage";
import { isTauri } from "@/lib/platform/tauri";
import { listenEventSafe } from "@/lib/platform/tauri-events";
import {
	isSyncMirrorPhase,
	isSyncProgressPhase,
	SYNC_INTERVAL_CHOICES,
	type SyncBackendConfig,
	type SyncCloudVault,
	type SyncOverwriteDirection,
	type SyncOverwritePreview,
	type SyncProgressEvent,
	type SyncScopeSizes,
	type SyncStateEvent,
	type SyncStatus,
	syncConfigure,
	syncDisconnect,
	syncGetStatus,
	syncJoinCloudVault,
	syncListCloudVaults,
	syncNow,
	syncOverwrite,
	syncOverwritePreview,
	syncScopeSizes,
} from "@/lib/sync/api";
import { notifySyncOutcome, restoreCloudVault } from "@/lib/sync/cloud-vaults";
import { syncPhaseDetail } from "@/lib/sync/progress";
import {
	BACKEND_OPTIONS,
	classifySyncError,
	DEGRADED_NOTICE_DISMISSED_KEY,
	defaultSyncConfig,
	hasCustomS3AdvancedOptions,
	hasSyncConfigChanged,
	isCloudSyncBlocked,
	localVaultChoices,
	shouldShowDegradedSyncToggle,
	visibleSyncStatus,
} from "@/lib/sync/sync-config-controller";
import { vaultDisplayName } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";

export function SyncPane({ vaultPath }: { vaultPath: string | null }) {
	const [vaults, setVaults] = useState(() => localVaultChoices(vaultPath));
	const [selectedVault, setSelectedVault] = useState<string | null>(
		() => localVaultChoices(vaultPath)[0] ?? null,
	);

	useEffect(() => {
		const choices = localVaultChoices(vaultPath);
		setVaults(choices);
		setSelectedVault((prev) => {
			if (vaultPath && choices.includes(vaultPath)) return vaultPath;
			if (prev && choices.includes(prev)) return prev;
			return choices[0] ?? null;
		});
	}, [vaultPath]);

	useEffect(() => {
		const onStorage = () => setVaults(localVaultChoices(vaultPath));
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, [vaultPath]);

	const handleVaultAdded = useCallback(
		(dir: string) => {
			setVaults(localVaultChoices(vaultPath));
			setSelectedVault(dir);
		},
		[vaultPath],
	);

	const localVault =
		isTauri() && selectedVault && !isRemoteVaultHandle(selectedVault)
			? selectedVault
			: null;
	return (
		<VaultSyncForm
			key={localVault}
			localVault={localVault}
			vaults={vaults}
			setSelectedVault={setSelectedVault}
			onVaultAdded={handleVaultAdded}
		/>
	);
}

function VaultSyncForm({
	localVault,
	vaults,
	setSelectedVault,
	onVaultAdded,
}: {
	localVault: string | null;
	vaults: string[];
	setSelectedVault: (vault: string | null) => void;
	onVaultAdded: (dir: string) => void;
}) {
	const { t } = useTranslation("settings");
	const mountedRef = useRef(true);
	const formVersion = useRef(0);
	const requestId = useRef(0);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const [status, setStatus] = useState<SyncStatus | null>(null);
	const [form, setForm] = useState<SyncBackendConfig>(defaultSyncConfig());
	const [saving, setSaving] = useState(false);
	const [syncing, setSyncing] = useState(false);
	const [progress, setProgress] = useState<SyncProgressEvent | null>(null);
	const [syncError, setSyncError] = useState<string | null>(null);
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [degradedNoticeDismissed, setDegradedNoticeDismissed] = useState(() =>
		readJsonStorage<boolean>(DEGRADED_NOTICE_DISMISSED_KEY, false),
	);
	const [overwriteDialog, setOverwriteDialog] = useState<{
		direction: SyncOverwriteDirection;
		preview: SyncOverwritePreview;
	} | null>(null);
	const [overwriting, setOverwriting] = useState(false);
	const [scopeSizes, setScopeSizes] = useState<SyncScopeSizes | null>(null);
	const [mirrors, setMirrors] = useState<SyncBackendConfig[]>([]);
	const [mirrorsDirty, setMirrorsDirty] = useState(false);
	// Live per-mirror state from `sync:mirror`, replaced by the persisted
	// `lastSyncAt` / `lastError` on the next status refresh.
	const [mirrorLive, setMirrorLive] = useState<
		Record<
			number,
			{ status: "started" | "published" | "error"; error?: string }
		>
	>({});
	const [activeOrgId, setActiveOrgId] = useState("");
	const [usageRevision, setUsageRevision] = useState(0);
	// Cloud vaults of the signed-in subject, for linking or downloading.
	const [cloudVaults, setCloudVaults] = useState<SyncCloudVault[] | null>(null);
	const [cloudVaultsLoading, setCloudVaultsLoading] = useState(false);
	const [joinDialog, setJoinDialog] = useState<SyncCloudVault | null>(null);
	const [joining, setJoining] = useState(false);
	const [downloading, setDownloading] = useState(false);
	const cloudSubject =
		form.agenteroSubject === "organization" ? "organization" : "user";
	const cloudUsage = useCloudUsage(
		cloudSubject,
		cloudSubject === "organization" ? activeOrgId || undefined : undefined,
		usageRevision,
		accountSurfaceEnabled,
	);

	useEffect(() => {
		if (!isTauri() || !accountSurfaceEnabled) return;
		let disposed = false;
		const cleanup: Array<() => void> = [];
		const register = (promise: Promise<() => void>) =>
			void promise.then((stop) => (disposed ? stop() : cleanup.push(stop)));
		const refreshSession = () => {
			void authClient.getSession().then((result) => {
				const id = result.data?.session.activeOrganizationId ?? "";
				if (!disposed) setActiveOrgId(id);
			});
		};
		refreshSession();
		register(
			onAuthenticated(() => {
				refreshSession();
				setUsageRevision((revision) => revision + 1);
			}),
		);
		register(
			onSignedOut(() => {
				setActiveOrgId("");
				setUsageRevision((revision) => revision + 1);
			}),
		);
		return () => {
			disposed = true;
			for (const stop of cleanup) stop();
		};
	}, []);

	const refresh = useCallback(async () => {
		if (!localVault) return;
		const id = ++requestId.current;
		const next = visibleSyncStatus(await syncGetStatus(localVault));
		if (id !== requestId.current) return;
		setStatus(next);
		setSyncing(next.running);
		if (mirrorsDirty) {
			// Keep an in-progress mirror edit from being overwritten by a status
			// refresh (the pane refreshes on every sync:state event).
		} else {
			setMirrors(next.mirrors.map((mirror) => mirror.config));
		}
		if (formVersion.current !== 0) return;
		formVersion.current++;
		if (next.config) {
			setForm(next.config);
			// Surface the advanced group when it holds non-default values.
			if (hasCustomS3AdvancedOptions(next.config)) {
				setAdvancedOpen(true);
			}
		} else {
			setForm(defaultSyncConfig());
			setAdvancedOpen(false);
		}
	}, [localVault, mirrorsDirty]);

	useEffect(() => {
		void refresh().catch((error) => notifyError(errorMessage(error)));
		return () => {
			requestId.current++;
		};
	}, [refresh]);

	// Cloud vaults for the selected space; empty until the subject is usable.
	const cloudOrgId =
		cloudSubject === "organization" ? activeOrgId || undefined : undefined;
	const refreshCloudVaults = useCallback(async () => {
		if (!cloudUsage?.signedIn) {
			setCloudVaults(null);
			return;
		}
		if (cloudSubject === "organization" && !activeOrgId) {
			setCloudVaults(null);
			return;
		}
		setCloudVaultsLoading(true);
		try {
			const list = await syncListCloudVaults(
				localVault,
				cloudSubject,
				cloudOrgId,
			);
			setCloudVaults(list);
		} catch (error) {
			setCloudVaults(null);
			notifyError(errorMessage(error));
		} finally {
			setCloudVaultsLoading(false);
		}
	}, [localVault, cloudUsage?.signedIn, cloudSubject, activeOrgId, cloudOrgId]);

	useEffect(() => {
		void refreshCloudVaults();
	}, [refreshCloudVaults]);

	useEffect(() => {
		if (!localVault) return;
		const offs = [
			listenEventSafe(events.syncState, (payload: SyncStateEvent) => {
				if (!matchesVault(localVault, payload.vaultPath)) return;
				setSyncing(payload.status === "syncing");
				setSyncError(
					payload.status === "error"
						? (payload.error ?? t("sync.statusError"))
						: null,
				);
				if (payload.status !== "syncing") {
					setProgress(null);
					setMirrorLive({});
					void refresh().catch(() => undefined);
				}
				if (payload.status === "error") {
					const detail = payload.error ?? t("sync.statusError");
					notifyError(
						payload.errorCode === "sync_no_conditional_writes"
							? t("sync.noConditionalWrites")
							: detail,
						{
							id: `sync:${localVault}`,
							description:
								payload.errorCode === "sync_no_conditional_writes"
									? detail
									: undefined,
						},
					);
				}
			}),
			listenEventSafe(events.syncProgress, (payload) => {
				if (
					matchesVault(localVault, payload.vaultPath) &&
					isSyncProgressPhase(payload.phase)
				) {
					setProgress(payload);
				}
			}),
			listenEventSafe(events.syncMirror, (payload) => {
				if (!matchesVault(localVault, payload.vaultPath)) return;
				if (!isSyncMirrorPhase(payload.status)) return;
				setMirrorLive((prev) => ({
					...prev,
					[payload.index]: {
						status: payload.status as "started" | "published" | "error",
						error: payload.error ?? undefined,
					},
				}));
				if (payload.status !== "started") {
					void refresh().catch(() => undefined);
				}
			}),
		];
		return () => {
			for (const off of offs) off();
		};
	}, [localVault, refresh, t]);

	useEffect(() => {
		if (!localVault) return;
		let cancelled = false;
		syncScopeSizes(localVault)
			.then((sizes) => {
				if (!cancelled) setScopeSizes(sizes);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [localVault]);

	const patch = (partial: Partial<SyncBackendConfig>) => {
		formVersion.current++;
		setForm((prev) => ({ ...prev, ...partial }));
	};

	// Download a cloud vault into a fresh local vault: bind its identity, pull
	// cloud files first, then ensure runtime folders/catalog. Switches the pane
	// to the new vault so progress and status follow the download.
	const downloadCloudVault = async (vault: SyncCloudVault) => {
		setDownloading(true);
		try {
			const result = await restoreCloudVault({
				vaultId: vault.vaultId,
				subject: cloudSubject,
				orgId: cloudOrgId,
				onBound: onVaultAdded,
			});
			if (!result) return;
			notifySyncOutcome(result.outcome);
			if (mountedRef.current) void refreshCloudVaults();
		} catch (error) {
			notifyError(errorMessage(error));
		} finally {
			if (mountedRef.current) setDownloading(false);
		}
	};

	if (!localVault) {
		if (!accountSurfaceEnabled) {
			return (
				<section>
					<PageTitle title={t("sync.title")} />
					<p className="text-muted-foreground text-sm">
						{t("sync.localVaultOnly")}
					</p>
				</section>
			);
		}
		return (
			<section>
				<PageTitle title={t("sync.title")} />
				<SettingsGroup>
					<SettingsRow label={t("sync.space")} htmlFor="sync-space">
						<Select
							value={form.agenteroSubject}
							onValueChange={(value) => {
								if (value !== "user" && value !== "organization") return;
								patch({
									agenteroSubject: value,
									agenteroOrgId: value === "organization" ? activeOrgId : "",
								});
							}}
						>
							<SelectTrigger id="sync-space" size="sm" className="w-44">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="user">{t("sync.spacePersonal")}</SelectItem>
								<SelectItem value="organization" disabled={!activeOrgId}>
									{t("sync.spaceTeam")}
								</SelectItem>
							</SelectContent>
						</Select>
					</SettingsRow>
					<div className="px-3.5 py-2.5">
						<CloudUsageLine
							subject={cloudSubject}
							orgId={cloudOrgId}
							revision={usageRevision}
						/>
						{cloudSubject === "organization" && !activeOrgId ? (
							<p className="text-muted-foreground text-xs">
								{t("sync.noTeam")}
							</p>
						) : null}
					</div>
					{cloudUsage?.signedIn ? (
						<CloudVaultSection
							vaults={cloudVaults}
							loading={cloudVaultsLoading}
							busy={downloading}
							onRefresh={() => void refreshCloudVaults()}
							onDownload={(vault) => void downloadCloudVault(vault)}
						/>
					) : null}
				</SettingsGroup>
				<p className="mt-3 text-muted-foreground text-xs">
					{t("sync.localVaultOnly")}
				</p>
			</section>
		);
	}

	const scope = form.scope;
	const patchScope = (key: keyof SyncBackendConfig["scope"], value: boolean) =>
		patch({ scope: { ...scope, [key]: value } });

	const isAgentero = form.backend === "agentero";
	const isWebdav = form.backend === "webdav";
	const isGit = form.backend === "git";
	const backendLocked = status?.configured === true;
	const providerLinks = isAgentero
		? []
		: isGit
			? GIT_PROVIDER_LINKS
			: isWebdav
				? WEBDAV_PROVIDER_LINKS
				: SYNC_PROVIDER_LINKS;
	const cloudBlocked = isCloudSyncBlocked(
		form,
		cloudUsage,
		cloudSubject,
		activeOrgId,
	);

	const reportSyncError = (error: unknown) => {
		const classified = classifySyncError(error, {
			noConditionalWrites: t("sync.noConditionalWrites"),
			gitAuthFailed: (detail) => t("sync.gitAuthFailed", { detail }),
			gitTlsFailed: (detail) => t("sync.gitTlsFailed", { detail }),
		});
		setSyncError(classified.stateError);
		notifyError(
			classified.toastTitle,
			classified.toastDescription
				? { description: classified.toastDescription }
				: undefined,
		);
	};

	const save = async () => {
		const version = formVersion.current;
		setSaving(true);
		try {
			const next = await syncConfigure(localVault, form, mirrors);
			requestId.current++;
			setStatus(next);
			setMirrors(next.mirrors.map((mirror) => mirror.config));
			setMirrorsDirty(false);
			if (next.config && formVersion.current === version) {
				formVersion.current++;
				setForm(next.config);
			}
			setSyncError(null);
			notifySuccess(t("sync.saved"));
		} catch (error) {
			reportSyncError(error);
		} finally {
			setSaving(false);
		}
	};

	const runSync = async () => {
		setSyncing(true);
		try {
			const outcome = await syncNow(localVault);
			setSyncError(null);
			notifySyncOutcome(outcome);
		} catch (error) {
			reportSyncError(error);
		} finally {
			setSyncing(false);
			setProgress(null);
			void refresh().catch(() => undefined);
		}
	};

	const disconnect = async () => {
		try {
			await syncDisconnect(localVault);
			requestId.current++;
			formVersion.current++;
			setStatus(null);
			setForm(defaultSyncConfig());
			setSyncError(null);
			void refresh().catch(() => undefined);
		} catch (error) {
			reportSyncError(error);
		}
	};

	// Link this local vault to a cloud vault: adopt its identity, rebind, then
	// run the first merge pass (identical files align, divergent notes keep
	// conflict copies).
	const joinCloudVault = async (vault: SyncCloudVault) => {
		setJoining(true);
		try {
			const next = await syncJoinCloudVault(
				localVault,
				vault.vaultId,
				cloudSubject,
				cloudOrgId,
			);
			setJoinDialog(null);
			requestId.current++;
			setStatus(next);
			setMirrors(next.mirrors.map((mirror) => mirror.config));
			setMirrorsDirty(false);
			if (next.config) {
				formVersion.current++;
				setForm(next.config);
			}
			setSyncError(null);
			void refreshCloudVaults();
			await runSync();
		} catch (error) {
			reportSyncError(error);
		} finally {
			setJoining(false);
			void refresh().catch(() => undefined);
		}
	};

	const openOverwrite = async (direction: SyncOverwriteDirection) => {
		try {
			const preview = await syncOverwritePreview(localVault, direction);
			setOverwriteDialog({ direction, preview });
		} catch (error) {
			reportSyncError(error);
		}
	};

	const confirmOverwrite = async () => {
		if (!overwriteDialog) return;
		setOverwriting(true);
		try {
			const outcome = await syncOverwrite(
				localVault,
				overwriteDialog.direction,
			);
			setOverwriteDialog(null);
			setSyncError(null);
			notifySuccess(
				t("sync.overwriteDone", {
					version: outcome.version,
					up: outcome.uploaded,
					down: outcome.downloaded,
					deleted: outcome.deletedLocal,
				}),
			);
		} catch (error) {
			reportSyncError(error);
		} finally {
			setOverwriting(false);
			void refresh().catch(() => undefined);
		}
	};

	const field = (
		key: keyof SyncBackendConfig,
		opts?: { type?: string; placeholder?: string },
	) => (
		<Input
			id={`sync-${key}`}
			className="w-64"
			type={opts?.type ?? "text"}
			placeholder={opts?.placeholder}
			value={String(form[key])}
			onChange={(e) => patch({ [key]: e.target.value })}
			autoComplete="off"
			spellCheck={false}
		/>
	);

	const statusText =
		syncing && progress
			? syncPhaseDetail(progress)
			: status?.lastSyncAt
				? t("sync.lastSync", {
						time: formatLocaleTimestamp(status.lastSyncAt),
					})
				: status?.configured
					? t("sync.neverSynced")
					: null;
	const syncStatusLabel = syncError
		? t("sync.statusError")
		: syncing
			? t("sync.statusSyncing")
			: status?.configured
				? t("sync.statusConnected")
				: t("sync.statusDisconnected");
	const syncStatusDotClass = syncError
		? "bg-destructive"
		: syncing
			? "bg-brand"
			: status?.configured
				? "bg-success"
				: "bg-muted-foreground/35";
	const configChanged = hasSyncConfigChanged(form, mirrors, status);
	const showDegradedSync = shouldShowDegradedSyncToggle(form, status);
	const degradedSyncRow = showDegradedSync ? (
		<SettingsRow
			label={
				<HelpLabel
					label={t("sync.allowDegradedSync")}
					help={t("sync.degradedSyncRisk")}
				/>
			}
			htmlFor="sync-allowDegradedSync"
		>
			<Switch
				id="sync-allowDegradedSync"
				checked={form.allowDegradedSync}
				onCheckedChange={(value) => patch({ allowDegradedSync: value })}
				disabled={syncing || saving}
			/>
		</SettingsRow>
	) : null;
	const primaryAction =
		!status?.configured || configChanged ? (
			<Button
				type="button"
				size="sm"
				onClick={() => void save()}
				disabled={saving || syncing || cloudBlocked}
			>
				{saving ? (
					<LoaderCircle data-icon="inline-start" className="animate-spin" />
				) : null}
				{isAgentero && !status?.configured
					? t("sync.useAccount")
					: status?.configured
						? t("sync.save")
						: t("sync.connect")}
			</Button>
		) : (
			<Button
				type="button"
				size="sm"
				onClick={() => void runSync()}
				disabled={syncing}
			>
				{syncing ? (
					<LoaderCircle data-icon="inline-start" className="animate-spin" />
				) : (
					<CloudUpload data-icon="inline-start" />
				)}
				{t("sync.syncNow")}
			</Button>
		);

	return (
		<section>
			<PageTitle
				title={
					<>
						<span className="inline-flex items-center gap-2">
							{t("sync.title")}
							<span
								role="status"
								aria-label={syncStatusLabel}
								title={syncError ?? syncStatusLabel}
								className={cn("size-2 rounded-full", syncStatusDotClass)}
							/>
						</span>
						{statusText ? (
							<span className="ml-2 font-normal text-muted-foreground text-xs">
								{statusText}
							</span>
						) : null}
					</>
				}
				actions={
					<>
						<span
							id="sync-vault-label"
							className="text-muted-foreground text-xs"
						>
							{t("sync.vault")}
						</span>
						<Select
							value={localVault ?? undefined}
							onValueChange={(value) => setSelectedVault(value || null)}
							disabled={vaults.length === 0}
						>
							<SelectTrigger
								size="sm"
								className="w-44"
								aria-labelledby="sync-vault-label"
								title={localVault ? displayPath(localVault) : undefined}
							>
								<SelectValue placeholder={t("sync.vaultPlaceholder")}>
									{localVault ? vaultDisplayName(localVault) : undefined}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{vaults.map((path) => (
									<SelectItem key={path} value={path}>
										<span className="flex min-w-0 flex-col items-start">
											<span className="truncate">{vaultDisplayName(path)}</span>
											<span className="truncate text-muted-foreground text-xs">
												{displayPath(path)}
											</span>
										</span>
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						{primaryAction}
					</>
				}
			/>

			<div className="mb-3 flex flex-wrap items-center gap-2">
				<span id="sync-backend-label" className="text-muted-foreground text-xs">
					{t("sync.backend")}
				</span>
				<Tooltip>
					<TooltipTrigger asChild>
						<span className="inline-flex">
							<Select
								value={form.backend}
								onValueChange={(value) => {
									if (
										value === "agentero" ||
										value === "s3" ||
										value === "webdav" ||
										value === "git"
									) {
										patch({ backend: value });
									}
								}}
								disabled={backendLocked}
							>
								<SelectTrigger
									id="sync-backend"
									size="sm"
									className="w-44"
									aria-labelledby="sync-backend-label"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{BACKEND_OPTIONS.map((option) => (
										<SelectItem key={option.value} value={option.value}>
											{t(option.labelKey)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</span>
					</TooltipTrigger>
					{backendLocked ? (
						<TooltipContent side="bottom">
							{t("sync.backendLocked")}
						</TooltipContent>
					) : null}
				</Tooltip>
				<div className="ml-auto flex flex-wrap items-center gap-1.5">
					{providerLinks.map((provider) => {
						const Icon = provider.icon;
						return (
							<Tooltip key={provider.id}>
								<TooltipTrigger asChild>
									<Button
										type="button"
										size="icon-sm"
										variant="outline"
										aria-label={t("sync.providerDocsAria", {
											name: provider.name,
										})}
										onClick={() => openExternalUrl(provider.docsUrl)}
									>
										<Icon
											className={cn("size-4", provider.iconClassName)}
											aria-hidden
										/>
									</Button>
								</TooltipTrigger>
								<TooltipContent side="bottom">{provider.name}</TooltipContent>
							</Tooltip>
						);
					})}
				</div>
			</div>

			{showDegradedSync && !degradedNoticeDismissed ? (
				<div className="mb-3 flex items-center gap-2 rounded-lg border border-warning-border bg-warning-surface px-3.5 py-2 text-xs">
					<TriangleAlert
						className="size-4 shrink-0 text-warning-ink"
						aria-hidden
					/>
					<span className="min-w-0 flex-1">
						{t("sync.noConditionalWritesShort")}
					</span>
					<button
						type="button"
						className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
						aria-label={t("sync.dismissNotice")}
						onClick={() => {
							writeJsonStorage(DEGRADED_NOTICE_DISMISSED_KEY, true);
							setDegradedNoticeDismissed(true);
						}}
					>
						<X className="size-3.5" aria-hidden />
					</button>
				</div>
			) : null}

			{isAgentero ? (
				<SettingsGroup>
					<SettingsRow label={t("sync.space")} htmlFor="sync-space">
						<Select
							value={form.agenteroSubject}
							onValueChange={(value) => {
								if (value !== "user" && value !== "organization") return;
								patch({
									agenteroSubject: value,
									agenteroOrgId: value === "organization" ? activeOrgId : "",
								});
							}}
							disabled={backendLocked}
						>
							<SelectTrigger id="sync-space" size="sm" className="w-44">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="user">{t("sync.spacePersonal")}</SelectItem>
								<SelectItem value="organization" disabled={!activeOrgId}>
									{t("sync.spaceTeam")}
								</SelectItem>
							</SelectContent>
						</Select>
					</SettingsRow>
					<div className="px-3.5 py-2.5">
						<CloudUsageLine
							subject={cloudSubject}
							orgId={
								cloudSubject === "organization"
									? activeOrgId || undefined
									: undefined
							}
							revision={usageRevision}
						/>
						{cloudSubject === "organization" && !activeOrgId ? (
							<p className="text-muted-foreground text-xs">
								{t("sync.noTeam")}
							</p>
						) : null}
					</div>
					{cloudUsage?.signedIn ? (
						<CloudVaultSection
							vaults={cloudVaults}
							loading={cloudVaultsLoading}
							busy={joining || downloading || syncing || saving}
							onRefresh={() => void refreshCloudVaults()}
							onJoin={(vault) => setJoinDialog(vault)}
							onDownload={(vault) => void downloadCloudVault(vault)}
						/>
					) : null}
				</SettingsGroup>
			) : isGit ? (
				<SettingsGroup>
					<SettingsRow
						label={t("sync.gitRemote")}
						description={t("sync.gitRemoteHint")}
						htmlFor="sync-gitRemote"
					>
						{field("gitRemote", {
							placeholder: "https://git.example.com/you/papers.git",
						})}
					</SettingsRow>
					<SettingsRow label={t("sync.gitBranch")} htmlFor="sync-gitBranch">
						{field("gitBranch", { placeholder: "main" })}
					</SettingsRow>
					<SettingsRow
						label={t("sync.gitAllowInsecureHttp")}
						description={t("sync.gitAllowInsecureHttpHint")}
						htmlFor="sync-gitAllowInsecureHttp"
					>
						<Switch
							id="sync-gitAllowInsecureHttp"
							checked={form.gitAllowInsecureHttp}
							onCheckedChange={(checked) =>
								patch({ gitAllowInsecureHttp: checked })
							}
						/>
					</SettingsRow>
					<SettingsRow
						label={t("sync.gitSslCa")}
						description={t("sync.gitSslCaHint")}
						htmlFor="sync-gitSslCaInfo"
					>
						{field("gitSslCaInfo", { placeholder: "/path/to/ca.pem" })}
					</SettingsRow>
				</SettingsGroup>
			) : isWebdav ? (
				<SettingsGroup>
					<SettingsRow label={t("sync.serverUrl")} htmlFor="sync-webdavUrl">
						{field("webdavUrl", {
							placeholder: "https://dav.jianguoyun.com/dav/agentero",
						})}
					</SettingsRow>
					<SettingsRow label={t("sync.username")} htmlFor="sync-webdavUsername">
						{field("webdavUsername")}
					</SettingsRow>
					<SettingsRow label={t("sync.password")} htmlFor="sync-webdavPassword">
						{field("webdavPassword", { type: "password" })}
					</SettingsRow>
					{degradedSyncRow}
					{status?.configured && !configChanged ? (
						<div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5">
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={syncing || saving}
								onClick={() => void openOverwrite("remoteToLocal")}
							>
								<ArrowDownToLine data-icon="inline-start" />
								{t("sync.overwritePull")}
							</Button>
							<Button
								type="button"
								variant="outline"
								size="sm"
								disabled={syncing || saving}
								onClick={() => void openOverwrite("localToRemote")}
							>
								<ArrowUpFromLine data-icon="inline-start" />
								{t("sync.overwritePush")}
							</Button>
						</div>
					) : null}
				</SettingsGroup>
			) : (
				<SettingsGroup>
					<SettingsRow label={t("sync.endpoint")} htmlFor="sync-endpoint">
						{field("endpoint", { placeholder: "https://…" })}
					</SettingsRow>
					<SettingsRow label={t("sync.bucket")} htmlFor="sync-bucket">
						{field("bucket")}
					</SettingsRow>
					<SettingsRow label={t("sync.accessKey")} htmlFor="sync-accessKey">
						{field("accessKey")}
					</SettingsRow>
					<SettingsRow label={t("sync.secretKey")} htmlFor="sync-secretKey">
						{field("secretKey", { type: "password" })}
					</SettingsRow>
					{degradedSyncRow}
				</SettingsGroup>
			)}

			<SettingsGroup>
				<SettingsRow label={t("sync.autoSync")} htmlFor="sync-autoSync">
					<Switch
						id="sync-autoSync"
						checked={form.autoSync}
						onCheckedChange={(checked) => patch({ autoSync: checked })}
					/>
				</SettingsRow>
				{form.autoSync ? (
					<SettingsRow label={t("sync.interval")} htmlFor="sync-interval">
						<Select
							value={String(form.intervalMinutes)}
							onValueChange={(value) =>
								patch({ intervalMinutes: Number(value) })
							}
						>
							<SelectTrigger id="sync-interval" size="sm" className="w-32">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{SYNC_INTERVAL_CHOICES.map((minutes) => (
									<SelectItem key={minutes} value={String(minutes)}>
										{t("sync.intervalMinutes", { count: minutes })}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</SettingsRow>
				) : null}
			</SettingsGroup>

			<SettingsSectionLabel className="mt-4">
				<HelpLabel
					label={t("sync.scope")}
					help={t(isGit ? "sync.scopeHintGit" : "sync.scopeHint")}
				/>
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow label={t("sync.scopePdf")} htmlFor="sync-scope-pdf">
					<span className="flex items-center gap-2">
						{scopeSizes ? (
							<span className="text-muted-foreground text-xs tabular-nums">
								{formatBytes(scopeSizes.pdf)}
							</span>
						) : null}
						<Switch
							id="sync-scope-pdf"
							checked={scope.pdf}
							onCheckedChange={(checked) => patchScope("pdf", checked)}
						/>
					</span>
				</SettingsRow>
				<SettingsRow label={t("sync.scopeSource")} htmlFor="sync-scope-source">
					<span className="flex items-center gap-2">
						{scopeSizes ? (
							<span className="text-muted-foreground text-xs tabular-nums">
								{formatBytes(scopeSizes.source)}
							</span>
						) : null}
						<Switch
							id="sync-scope-source"
							checked={scope.source}
							onCheckedChange={(checked) => patchScope("source", checked)}
						/>
					</span>
				</SettingsRow>
				<SettingsRow
					label={t("sync.scopeAttachments")}
					htmlFor="sync-scope-attachments"
				>
					<span className="flex items-center gap-2">
						{scopeSizes ? (
							<span className="text-muted-foreground text-xs tabular-nums">
								{formatBytes(scopeSizes.attachments)}
							</span>
						) : null}
						<Switch
							id="sync-scope-attachments"
							checked={scope.attachments}
							onCheckedChange={(checked) => patchScope("attachments", checked)}
						/>
					</span>
				</SettingsRow>
				<SettingsRow
					label={t("sync.scopeTranslation")}
					htmlFor="sync-scope-translation"
				>
					<span className="flex items-center gap-2">
						{scopeSizes ? (
							<span className="text-muted-foreground text-xs tabular-nums">
								{formatBytes(scopeSizes.translation)}
							</span>
						) : null}
						<Switch
							id="sync-scope-translation"
							checked={scope.translation}
							onCheckedChange={(checked) => patchScope("translation", checked)}
						/>
					</span>
				</SettingsRow>
				<SettingsRow label={t("sync.scopeImages")} htmlFor="sync-scope-images">
					<span className="flex items-center gap-2">
						{scopeSizes ? (
							<span className="text-muted-foreground text-xs tabular-nums">
								{formatBytes(scopeSizes.images)}
							</span>
						) : null}
						<Switch
							id="sync-scope-images"
							checked={scope.images}
							onCheckedChange={(checked) => patchScope("images", checked)}
						/>
					</span>
				</SettingsRow>
			</SettingsGroup>

			{form.backend === "s3" ? (
				<Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
					<CollapsibleTrigger asChild>
						<button
							type="button"
							className="mb-2 flex items-center gap-1 text-muted-foreground text-xs outline-none transition-colors hover:text-foreground"
							aria-label={t("sync.advanced")}
						>
							<ChevronRight
								className={cn(
									"size-3.5 transition-transform",
									advancedOpen && "rotate-90",
								)}
							/>
							{t("sync.advanced")}
						</button>
					</CollapsibleTrigger>
					<CollapsibleContent>
						<SettingsGroup>
							<SettingsRow label={t("sync.region")} htmlFor="sync-region">
								{field("region")}
							</SettingsRow>
							<SettingsRow
								label={
									<HelpLabel
										label={t("sync.prefix")}
										help={t("sync.prefixHint")}
									/>
								}
								htmlFor="sync-prefix"
							>
								{field("prefix")}
							</SettingsRow>
							<SettingsRow
								label={
									<HelpLabel
										label={t("sync.pathStyle")}
										help={t("sync.pathStyleHint")}
									/>
								}
								htmlFor="sync-pathStyle"
							>
								<Switch
									id="sync-pathStyle"
									checked={form.forcePathStyle}
									onCheckedChange={(checked) =>
										patch({ forcePathStyle: checked })
									}
								/>
							</SettingsRow>
							<SettingsRow
								label={
									<HelpLabel
										label={t("sync.userAgent")}
										help={t("sync.userAgentHint")}
									/>
								}
								htmlFor="sync-userAgent"
							>
								{field("userAgent", { placeholder: "rclone/v1.70.0" })}
							</SettingsRow>
							<SettingsRow
								label={
									<HelpLabel
										label={t("sync.minRequestIntervalMs")}
										help={t("sync.minRequestIntervalMsHint")}
									/>
								}
								htmlFor="sync-minRequestIntervalMs"
							>
								<Input
									id="sync-minRequestIntervalMs"
									className="w-64"
									type="number"
									min={0}
									max={60000}
									step={100}
									placeholder={t("sync.minRequestIntervalMsPlaceholder")}
									value={
										form.minRequestIntervalMs
											? String(form.minRequestIntervalMs)
											: ""
									}
									onChange={(e) => {
										const raw = e.target.value.trim();
										if (!raw) {
											patch({ minRequestIntervalMs: undefined });
											return;
										}
										const parsed = Number.parseInt(raw, 10);
										patch({
											minRequestIntervalMs:
												Number.isNaN(parsed) || parsed <= 0
													? undefined
													: parsed,
										});
									}}
									autoComplete="off"
								/>
							</SettingsRow>
						</SettingsGroup>
					</CollapsibleContent>
				</Collapsible>
			) : null}

			<MirrorSection
				mirrors={mirrors}
				statuses={status?.mirrors ?? []}
				live={mirrorLive}
				onChange={(next) => {
					setMirrorsDirty(true);
					setMirrors(next);
				}}
			/>

			<div className="mt-4 flex items-center gap-2">
				{status?.configured ? (
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="text-destructive-ink hover:text-destructive-ink"
						onClick={() => void disconnect()}
						disabled={syncing}
					>
						<Unplug data-icon="inline-start" aria-hidden />
						{t("sync.disconnect")}
					</Button>
				) : null}
			</div>
			<Dialog
				open={overwriteDialog !== null}
				onOpenChange={(open) => {
					if (!open && !overwriting) setOverwriteDialog(null);
				}}
			>
				<DialogContent className="sm:max-w-md">
					<DialogHeader>
						<DialogTitle>
							{overwriteDialog?.direction === "remoteToLocal"
								? t("sync.overwritePullTitle")
								: t("sync.overwritePushTitle")}
						</DialogTitle>
						<DialogDescription>
							{overwriteDialog?.direction === "remoteToLocal"
								? t("sync.overwritePullBody", {
										delete: overwriteDialog.preview.willDeleteLocal,
										download: overwriteDialog.preview.willDownload,
										version: overwriteDialog.preview.remoteVersion,
									})
								: overwriteDialog
									? t("sync.overwritePushBody", {
											upload: overwriteDialog.preview.willUpload,
											remove: overwriteDialog.preview.willRemoveRemote,
											version: overwriteDialog.preview.remoteVersion,
										})
									: null}
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setOverwriteDialog(null)}
							disabled={overwriting}
						>
							{t("sync.cancel")}
						</Button>
						<Button
							type="button"
							variant="destructive"
							onClick={() => void confirmOverwrite()}
							disabled={overwriting}
						>
							{overwriting ? (
								<LoaderCircle
									data-icon="inline-start"
									className="animate-spin"
								/>
							) : null}
							{t("sync.overwriteConfirm")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
			<Dialog
				open={joinDialog !== null}
				onOpenChange={(open) => {
					if (!open && !joining) setJoinDialog(null);
				}}
			>
				<DialogContent className="sm:max-w-md">
					<DialogHeader>
						<DialogTitle>
							{joinDialog ? (
								<Trans
									t={t}
									i18nKey="sync.joinVaultTitle"
									values={{ name: joinDialog.name }}
									components={{ b: <strong /> }}
								/>
							) : null}
						</DialogTitle>
						<DialogDescription className="flex items-start gap-1">
							<span className="min-w-0 flex-1">{t("sync.joinVaultShort")}</span>
							<Tooltip>
								<TooltipTrigger asChild>
									<button
										type="button"
										className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground"
										aria-label={t("sync.joinVaultRules")}
									>
										<CircleQuestionMark className="size-3.5" aria-hidden />
									</button>
								</TooltipTrigger>
								<TooltipContent side="top" className="max-w-72">
									{joinDialog
										? t("sync.joinVaultBody", { name: joinDialog.name })
										: null}
								</TooltipContent>
							</Tooltip>
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							onClick={() => setJoinDialog(null)}
							disabled={joining}
						>
							{t("sync.cancel")}
						</Button>
						<Button
							type="button"
							onClick={() => {
								if (joinDialog) void joinCloudVault(joinDialog);
							}}
							disabled={joining}
						>
							{joining ? (
								<LoaderCircle
									data-icon="inline-start"
									className="animate-spin"
								/>
							) : (
								<Link2 data-icon="inline-start" />
							)}
							{t("sync.joinConfirm")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}
