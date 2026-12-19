import { getVersion } from "@tauri-apps/api/app";
import { appLogDir } from "@tauri-apps/api/path";
import { openPath } from "@tauri-apps/plugin-opener";
import {
	ArrowRight,
	Download,
	FolderOpen,
	History,
	Info,
	Languages,
	LoaderCircle,
	RefreshCw,
	Star,
	Telescope,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import agenteroAppIcon from "@/assets/agentero-app-icon.svg";
import {
	PageTitle,
	SettingsGroup,
	SettingsRow,
} from "@/components/settings/settings-layout";
import { openChangelog } from "@/components/shell/changelog-host";
import { Button } from "@/components/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	plazaScratchClear,
	plazaScratchStats,
} from "@/lib/agent/plaza-scratch";
import { errorText } from "@/lib/core/error";
import {
	clearReflowCaches,
	openReflowCacheFolder,
	reflowCacheUsage,
} from "@/lib/pdf/reflow/cache-manage";
import { clearLogs } from "@/lib/platform/logger";
import { openExternalUrl } from "@/lib/platform/open-external";
import { isMobileApp, isTauri } from "@/lib/platform/tauri";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import {
	checkForUpdate,
	getUpdateSnapshot,
	installAvailableUpdate,
	subscribeUpdate,
	type UpdateSnapshot,
} from "@/lib/update";

const GITHUB_REPO_URL = "https://github.com/poco-ai/Agentero";

export function AboutPane() {
	const { t } = useTranslation("settings");
	const [version, setVersion] = useState<string>();
	const [update, setUpdate] = useState<UpdateSnapshot>(getUpdateSnapshot);
	const [logsBusy, setLogsBusy] = useState(false);
	const [scratchStats, setScratchStats] = useState<{
		papers: number;
		bytes: number;
	} | null>(null);
	const [scratchBusy, setScratchBusy] = useState(false);
	const [reflowUsage, setReflowUsage] = useState<{
		papers: number;
		bytes: number;
	} | null>(null);
	const [reflowBusy, setReflowBusy] = useState(false);

	useEffect(() => {
		void getVersion()
			.then(setVersion)
			.catch(() => undefined);
	}, []);
	useEffect(() => subscribeUpdate(setUpdate), []);

	const checking = update.phase === "checking";
	const installing =
		update.phase === "downloading" || update.phase === "installing";
	const onCheck = () => {
		void checkForUpdate();
	};
	const onInstall = () => {
		void installAvailableUpdate();
	};
	const onOpenLogFolder = () => {
		void appLogDir()
			.then((dir) => openPath(dir))
			.catch((err) => {
				console.error("open log folder failed", err);
				notifyError(t("about.logs.openFailed"), {
					description: errorText(err),
				});
			});
	};
	const onClearLogs = () => {
		setLogsBusy(true);
		void clearLogs()
			.then(() => notifySuccess(t("about.logs.clearDone")))
			.catch((err) =>
				notifyError(t("about.logs.clearFailed"), {
					description: errorText(err),
				}),
			)
			.finally(() => setLogsBusy(false));
	};

	const refreshScratchStats = useCallback(() => {
		if (!isTauri()) return;
		void plazaScratchStats()
			.then(setScratchStats)
			.catch(() => setScratchStats(null));
	}, []);

	useEffect(() => {
		refreshScratchStats();
	}, [refreshScratchStats]);

	const refreshReflowUsage = useCallback(() => {
		if (!isTauri()) return;
		void reflowCacheUsage()
			.then(setReflowUsage)
			.catch(() => setReflowUsage(null));
	}, []);

	useEffect(() => {
		refreshReflowUsage();
	}, [refreshReflowUsage]);

	const onClearReflowCache = () => {
		setReflowBusy(true);
		void clearReflowCaches()
			.then(async () => {
				notifySuccess(t("about.reflowCache.clearDone"));
				refreshReflowUsage();
			})
			.catch((err) =>
				notifyError(t("about.reflowCache.clearFailed"), {
					description: errorText(err),
				}),
			)
			.finally(() => setReflowBusy(false));
	};

	const onOpenReflowCacheFolder = () => {
		void openReflowCacheFolder().catch((err) => {
			console.error("open reflow cache folder failed", err);
			notifyError(t("about.reflowCache.openFailed"), {
				description: errorText(err),
			});
		});
	};

	const onClearScratch = () => {
		setScratchBusy(true);
		void plazaScratchClear()
			.then(async () => {
				notifySuccess(t("about.scratch.clearDone"));
				refreshScratchStats();
			})
			.catch((err) =>
				notifyError(t("about.scratch.clearFailed"), {
					description: errorText(err),
				}),
			)
			.finally(() => setScratchBusy(false));
	};

	return (
		<>
			<PageTitle
				title={t("about.title")}
				actions={
					<>
						{!isMobileApp() && (
							<Button
								variant="ghost"
								size="sm"
								onClick={() =>
									openChangelog({ kind: "history", currentVersion: version })
								}
							>
								<History data-icon="inline-start" aria-hidden />
								{t("about.update.history")}
							</Button>
						)}
						<Button
							variant="outline"
							size="sm"
							onClick={() => openExternalUrl(GITHUB_REPO_URL)}
						>
							<Star data-icon="inline-start" className="star-twinkle" />
							{t("about.starGithub")}
						</Button>
					</>
				}
			/>
			<SettingsGroup>
				<div className="flex flex-wrap items-center justify-between gap-4 px-3.5 py-4">
					<div className="flex min-w-0 items-center gap-3">
						<img
							src={agenteroAppIcon}
							alt=""
							aria-hidden
							className="size-10 shrink-0 rounded-lg"
						/>
						<div className="min-w-0 space-y-0.5">
							<p className="font-semibold text-base text-foreground">
								Agentero
							</p>
							{version && (
								<p className="flex flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
									<span>{t("about.version", { version })}</span>
									{update.availableVersion && (
										<span className="inline-flex items-center gap-0.5 font-medium text-emerald-600 dark:text-emerald-400">
											<ArrowRight aria-hidden className="size-3" />
											{`v${update.availableVersion}`}
										</span>
									)}
								</p>
							)}
						</div>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						{update.availableVersion && (
							<Button
								variant="link"
								size="sm"
								onClick={() => {
									if (update.availableVersion)
										openChangelog({
											kind: "release",
											version: update.availableVersion,
										});
								}}
							>
								{t("about.update.releaseNotes")}
							</Button>
						)}
						{update.phase === "available" ? (
							<Button size="sm" onClick={onInstall}>
								<Download data-icon="inline-start" />
								{t("about.update.downloadInstall")}
							</Button>
						) : update.phase === "unsupported" ? null : (
							<Button
								variant="outline"
								size="sm"
								disabled={checking || installing}
								onClick={onCheck}
							>
								{checking || installing ? (
									<LoaderCircle
										data-icon="inline-start"
										className="animate-spin"
									/>
								) : (
									<RefreshCw data-icon="inline-start" />
								)}
								{t("about.update.check")}
							</Button>
						)}
					</div>
				</div>
			</SettingsGroup>
			{isTauri() ? (
				<SettingsGroup>
					<SettingsRow
						label={
							<span className="inline-flex items-center gap-1.5">
								<FolderOpen
									className="size-3.5 shrink-0 text-muted-foreground"
									aria-hidden
								/>
								{t("about.logs.label")}
							</span>
						}
					>
						<div className="flex items-center gap-2">
							<Button variant="outline" size="sm" onClick={onOpenLogFolder}>
								{t("about.logs.open")}
							</Button>
							<Button
								variant="outline"
								size="sm"
								disabled={logsBusy}
								onClick={onClearLogs}
							>
								{logsBusy ? (
									<LoaderCircle
										data-icon="inline-start"
										className="animate-spin"
									/>
								) : null}
								{t("about.logs.clear")}
							</Button>
						</div>
					</SettingsRow>
				</SettingsGroup>
			) : null}
			{isTauri() ? (
				<SettingsGroup>
					<SettingsRow
						label={
							<span className="inline-flex items-center gap-1.5">
								<Telescope
									className="size-3.5 shrink-0 text-muted-foreground"
									aria-hidden
								/>
								{t("about.scratch.label")}
							</span>
						}
					>
						<div className="flex items-center gap-2">
							{scratchStats?.bytes ? (
								<span className="text-muted-foreground text-xs">
									{t("about.scratch.summary", {
										papers: scratchStats.papers,
										size: `${(scratchStats.bytes / 1024 / 1024).toFixed(1)} MB`,
									})}
								</span>
							) : null}
							{/* Gate on bytes, not papers: failed parses leave an
							    orphaned paper.pdf (bytes > 0, papers == 0) that
							    must stay clearable. */}
							<Button
								variant="outline"
								size="sm"
								disabled={scratchBusy || !scratchStats?.bytes}
								onClick={onClearScratch}
							>
								{scratchBusy ? (
									<LoaderCircle
										data-icon="inline-start"
										className="animate-spin"
									/>
								) : null}
								{t("about.scratch.clear")}
							</Button>
						</div>
					</SettingsRow>
				</SettingsGroup>
			) : null}
			{isTauri() ? (
				<SettingsGroup>
					<SettingsRow
						label={
							<span className="inline-flex items-center gap-1.5">
								<Languages
									className="size-3.5 shrink-0 text-muted-foreground"
									aria-hidden
								/>
								{t("about.reflowCache.label")}
								<Tooltip>
									<TooltipTrigger asChild>
										<Info
											className="size-3.5 shrink-0 text-muted-foreground"
											aria-hidden
										/>
									</TooltipTrigger>
									<TooltipContent>{t("about.reflowCache.tip")}</TooltipContent>
								</Tooltip>
							</span>
						}
						description={
							reflowUsage?.bytes
								? t("about.reflowCache.summary", {
										size: `${(reflowUsage.bytes / 1024 / 1024).toFixed(1)} MB`,
									})
								: undefined
						}
					>
						<div className="flex items-center gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={reflowBusy}
								onClick={onOpenReflowCacheFolder}
							>
								{t("about.reflowCache.open")}
							</Button>
							<Button
								variant="outline"
								size="sm"
								disabled={reflowBusy || !reflowUsage?.bytes}
								onClick={onClearReflowCache}
							>
								{reflowBusy ? (
									<LoaderCircle
										data-icon="inline-start"
										className="animate-spin"
									/>
								) : null}
								{t("about.reflowCache.clear")}
							</Button>
						</div>
					</SettingsRow>
				</SettingsGroup>
			) : null}
		</>
	);
}
