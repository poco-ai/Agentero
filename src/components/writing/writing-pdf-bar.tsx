/**
 * Compile controls on the PDF pane, in the same place Overleaf puts Recompile.
 */

import {
	Check,
	ChevronDown,
	Download,
	ExternalLink,
	History,
	LoaderCircle,
	MonitorPlay,
	Play,
	ShieldCheck,
	Square,
	Workflow,
} from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SiGithub } from "react-icons/si";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { WritingProblems } from "@/components/writing/writing-problems";
import { commands } from "@/generated/bindings";
import { useCitationAuditState } from "@/hooks/use-writing-citation-audit";
import {
	useWritingProject,
	useWritingProjectRelative,
} from "@/hooks/use-writing-project";
import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { errorText } from "@/lib/core/error";
import { normalizePath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { backgroundTasksStore } from "@/lib/jobs/background-tasks";
import { cancelTask } from "@/lib/jobs/tasks";
import { callCommandResult } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import { isTauri } from "@/lib/platform/tauri";
import { ensureTexBuildEvents, texBuildStore } from "@/lib/tex/build-state";
import {
	canInstallLatexRuntime,
	cleanTexAuxFiles,
	engineChoiceForRoot,
	initTexEngines,
	installLatexRuntimeInBackground,
	latexDownloadUrl,
	type TexEngineChoice,
	texCompileStore,
} from "@/lib/tex/compile-store";
import { rememberTexEngine } from "@/lib/tex/engine";
import { getVaultPath } from "@/lib/vault/store";
import {
	isWritingCompiler,
	setWritingProjectCompiler,
} from "@/lib/vault/writing-manifest";
import { compileTexProject } from "@/lib/workspace/actions";
import { auditAlertCount } from "@/lib/writing/citation-audit";
import {
	COMPILE_SUCCESS_FLASH_MS,
	compileButtonDisplay,
	compileButtonPhase,
	shouldFlashCompileSuccess,
} from "@/lib/writing/compile-button";
import {
	readLegacyWritingGitHubSyncConfig,
	subscribeLegacyWritingSync,
	type WritingGitHubLink,
	writingGitHubLinkFromConfig,
} from "@/lib/writing/github";
import {
	closeWritingHistory,
	openWritingHistory,
	openWritingSync,
	writingStore,
} from "@/lib/writing/store";
import { writingSyncPrefsFromConfig } from "@/lib/writing/sync-prefs";
import { bumpWritingTreeRevision } from "@/lib/writing/tree-target";
import {
	isWritingAutoSyncPaused,
	resumeWritingAutoSync,
	uploadWritingProject,
} from "@/lib/writing/upload";
import { useWritingCloudContext } from "./writing-cloud-context";
import { WritingCloudControl } from "./writing-cloud-controls";

export function WritingPdfBar({
	rootFile,
	livePreview,
	onLivePreviewChange,
	auditOpen = false,
	onToggleAudit,
	figureOpen = false,
	onToggleFigure,
	manageSync = true,
}: {
	rootFile: string;
	livePreview: boolean;
	onLivePreviewChange: (live: boolean) => void;
	auditOpen?: boolean;
	onToggleAudit?: () => void;
	figureOpen?: boolean;
	onToggleFigure?: () => void;
	manageSync?: boolean;
}) {
	const { t } = useTranslation(["sidebar", "latexBuild", "citationAudit"]);
	const { audit, running: auditRunning } = useCitationAuditState(rootFile);
	const auditAlerts = auditAlertCount(audit);
	const auditBadgeTone = auditRunning ? "text-brand-ink" : "text-destructive";
	const cloud = useWritingCloudContext();
	manageSync = manageSync && !cloud.session;
	const key = normalizePath(rootFile);
	const engines = useStore(texCompileStore, (state) => state.engines);
	const enginesLoading = useStore(
		texCompileStore,
		(state) => state.enginesLoading,
	);
	const compilingPath = useStore(
		texCompileStore,
		(state) => state.compilingPath,
	);
	const snapshot = useStore(texBuildStore, (state) => state.byRoot[key]);
	const phase = compileButtonPhase({
		compilingPath,
		rootFile: key,
		status: snapshot?.status,
	});
	const [trackedPhase, setTrackedPhase] = useState(phase);
	const [successFlash, setSuccessFlash] = useState(false);
	if (phase !== trackedPhase) {
		setTrackedPhase(phase);
		setSuccessFlash(shouldFlashCompileSuccess(trackedPhase, phase));
	}
	useEffect(() => {
		if (!successFlash) return;
		const timer = window.setTimeout(
			() => setSuccessFlash(false),
			COMPILE_SUCCESS_FLASH_MS,
		);
		return () => window.clearTimeout(timer);
	}, [successFlash]);
	const display = compileButtonDisplay(phase, successFlash);
	const running = display === "running";
	const ready = enginesLoading || engines.length > 0;
	const latexInstallTask = useStore(backgroundTasksStore, (state) =>
		state.tasks.find(
			(task) =>
				task.kind === "latexInstall" &&
				(task.status === "queued" || task.status === "running"),
		),
	);
	const vault = getVaultPath();
	const projectRelative = useWritingProjectRelative(vault, rootFile);
	const projectLookup = useWritingProject(vault, rootFile);
	const writingProject =
		projectLookup.status === "ready" ? projectLookup.project : null;
	const engineEditable =
		!cloud.session ||
		(cloud.state?.role !== "viewer" && cloud.state?.status !== "denied");
	const historyActive = useStore(writingStore, (state) => state.historyActive);
	const [engineChoice, setEngineChoice] = useState<TexEngineChoice | null>(
		null,
	);
	const [syncing, setSyncing] = useState(false);
	const [, refreshLegacySync] = useReducer((value: number) => value + 1, 0);
	const syncConfig =
		writingProject?.manifest.githubSync ??
		(vault && projectRelative
			? readLegacyWritingGitHubSyncConfig(vault, projectRelative)
			: null);
	const github = writingGitHubLinkFromConfig(syncConfig);
	const { mode: syncMode, intervalMinutes: syncMinutes } =
		writingSyncPrefsFromConfig(syncConfig);

	useEffect(() => {
		initTexEngines();
		void ensureTexBuildEvents();
	}, []);

	useEffect(() => subscribeLegacyWritingSync(refreshLegacySync), []);

	useEffect(() => {
		if (
			projectLookup.status === "pending" ||
			(enginesLoading && engines.length === 0)
		)
			return;
		let cancelled = false;
		void engineChoiceForRoot(key)
			.then((choice) => {
				if (!cancelled) setEngineChoice(choice);
			})
			.catch(() => {
				if (!cancelled) setEngineChoice(null);
			});
		return () => {
			cancelled = true;
		};
	}, [key, engines, enginesLoading, projectLookup]);

	async function runSync(link: WritingGitHubLink, quiet = false) {
		if (!projectRelative) return;
		setSyncing(true);
		try {
			await uploadWritingProject(projectRelative, link, quiet);
		} finally {
			setSyncing(false);
		}
	}

	const runSyncRef = useRef(runSync);
	runSyncRef.current = runSync;
	const seenJob = useRef<string | null>(null);

	useEffect(() => {
		return texBuildStore.subscribe((state) => {
			const snap = state.byRoot[key];
			if (
				!snap?.jobId ||
				snap.status === "running" ||
				snap.status === "cancelled"
			) {
				return;
			}
			if (seenJob.current === snap.jobId) return;
			seenJob.current = snap.jobId;
			if (
				!manageSync ||
				!projectRelative ||
				syncMode !== "onCompile" ||
				!github
			)
				return;
			if (isWritingAutoSyncPaused()) return;
			void runSyncRef.current(github, true);
		});
	}, [key, projectRelative, syncMode, github, manageSync]);

	useEffect(() => {
		if (!manageSync || !projectRelative || syncMode !== "interval" || !github)
			return;
		const timer = window.setInterval(
			() => {
				if (isWritingAutoSyncPaused()) return;
				void runSyncRef.current(github, true);
			},
			syncMinutes * 60 * 1000,
		);
		return () => window.clearInterval(timer);
	}, [projectRelative, syncMode, syncMinutes, github, manageSync]);

	async function selectEngine(engineId: string) {
		if (!engineChoice || engineChoice.locked || !engineEditable) return;
		if (engineChoice.engineId === engineId) return;
		if (writingProject) {
			if (!vault || !isWritingCompiler(engineId)) return;
			try {
				await setWritingProjectCompiler(vault, key, engineId);
				bumpWritingTreeRevision();
				setEngineChoice({ ...engineChoice, engineId });
			} catch (error) {
				notifyError(errorText(error));
			}
			return;
		}
		rememberTexEngine(engineChoice.rootPath, engineId);
		setEngineChoice({ ...engineChoice, engineId });
	}

	function syncProject() {
		resumeWritingAutoSync();
		if (!github) {
			openWritingSync();
			return;
		}
		void runSync(github);
	}

	async function toggleLivePreview() {
		if (livePreview) {
			onLivePreviewChange(false);
			return;
		}
		if (!isTauri()) return;
		const status = await callCommandResult(() => commands.rtexStatus());
		if (status.status === "error" || !status.data.available) {
			notifyError(
				(status.status === "error"
					? status.error.message
					: status.data.error) ?? t("fileTree.livePreviewUnavailable"),
			);
			return;
		}
		onLivePreviewChange(true);
	}

	return (
		<div className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-hidden pr-2 pl-1 @max-[228px]:overflow-x-auto @max-[228px]:[scrollbar-width:none]">
			<div
				className="inline-flex items-stretch"
				data-compile-state={display}
				aria-busy={running || undefined}
			>
				<Button
					type="button"
					size="sm"
					className={cn(
						"relative rounded-r-none",
						running && "disabled:opacity-100",
					)}
					disabled={!ready || running}
					aria-disabled={!ready || running || undefined}
					aria-label={running ? t("writing.compiling") : t("writing.recompile")}
					onClick={() => {
						if (!ready || running) return;
						void compileTexProject(rootFile);
					}}
				>
					{/* Compiling keeps the idle label in flow but hidden, so the split
					    control does not change width while only the spinner shows. */}
					<span
						className={cn(
							"inline-flex items-center gap-1",
							running && "invisible",
						)}
						aria-hidden={running || undefined}
					>
						{display === "succeeded" ? (
							<Check aria-hidden />
						) : (
							<Play aria-hidden />
						)}
						<span className="hidden @[400px]:inline">
							{display === "succeeded"
								? t("fileTree.compileSuccess")
								: t("writing.recompile")}
						</span>
					</span>
					{running ? (
						<LoaderCircle
							className="absolute inset-0 m-auto animate-spin motion-reduce:animate-none"
							aria-hidden
						/>
					) : null}
				</Button>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							type="button"
							size="sm"
							className="rounded-l-none border-l border-primary-foreground/25 px-1.5"
							aria-label={t("writing.compileMenu")}
							disabled={enginesLoading}
						>
							<ChevronDown aria-hidden />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start">
						<DropdownMenuItem
							disabled={!ready || running}
							onSelect={() => {
								void compileTexProject(rootFile, "force");
							}}
						>
							{t("latexBuild:rebuild")}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={!ready || running}
							onSelect={() => {
								void compileTexProject(rootFile, "clean");
							}}
						>
							{t("latexBuild:cleanRebuild")}
						</DropdownMenuItem>
						<DropdownMenuItem
							disabled={!ready || running}
							onSelect={() => {
								void cleanTexAuxFiles(rootFile);
							}}
						>
							{t("fileTree.cleanAux")}
						</DropdownMenuItem>
						<DropdownMenuSeparator />
						<DropdownMenuLabel>{t("fileTree.latexEngine")}</DropdownMenuLabel>
						{engineChoice?.locked ? (
							<DropdownMenuLabel className="text-[11px] font-normal">
								{t("latexPanel.engineFromFile")}
							</DropdownMenuLabel>
						) : null}
						{enginesLoading ? (
							<DropdownMenuItem disabled>
								{t("fileTree.detectingEngines")}
							</DropdownMenuItem>
						) : engines.length === 0 ? (
							canInstallLatexRuntime() ? (
								<DropdownMenuItem
									disabled={Boolean(latexInstallTask)}
									onSelect={() => {
										void installLatexRuntimeInBackground();
									}}
								>
									{latexInstallTask ? (
										<LoaderCircle className="size-4 animate-spin" aria-hidden />
									) : (
										<Download className="size-4" aria-hidden />
									)}
									<span>
										{latexInstallTask
											? t("fileTree.installingTinyTex")
											: t("fileTree.installTinyTex")}
									</span>
								</DropdownMenuItem>
							) : (
								<DropdownMenuItem
									onSelect={() => openExternalUrl(latexDownloadUrl())}
								>
									<ExternalLink className="size-4" aria-hidden />
									<span>{t("fileTree.downloadLatex")}</span>
								</DropdownMenuItem>
							)
						) : (
							engines.map((engine) => {
								const selected = engineChoice?.engineId === engine.id;
								return (
									<DropdownMenuItem
										key={engine.id}
										disabled={engineChoice?.locked || !engineEditable}
										onSelect={() => {
											void selectEngine(engine.id);
										}}
										className="justify-between"
									>
										<span>{engine.label}</span>
										<Check
											className={cn("size-4", !selected && "invisible")}
											aria-hidden
										/>
									</DropdownMenuItem>
								);
							})
						)}
						<DropdownMenuSeparator />
						<DropdownMenuItem
							onSelect={() => void toggleLivePreview()}
							className="justify-between"
						>
							<span className="flex items-center gap-1.5">
								<MonitorPlay className="size-4" aria-hidden />
								{t("fileTree.liveCompile")}
							</span>
							<Check
								className={cn("size-4", !livePreview && "invisible")}
								aria-hidden
							/>
						</DropdownMenuItem>
						{snapshot?.status === "running" && snapshot.jobId ? (
							<DropdownMenuItem
								onSelect={() => {
									if (snapshot.jobId) cancelTask(snapshot.jobId);
								}}
							>
								<Square aria-hidden />
								{t("latexBuild:stop")}
							</DropdownMenuItem>
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			<WritingProblems rootFile={rootFile} />
			{onToggleFigure && (
				<Button
					type="button"
					variant={figureOpen ? "secondary" : "ghost"}
					size="sm"
					aria-pressed={figureOpen}
					title={t("latexBuild:figure.title")}
					aria-label={t("latexBuild:figure.title")}
					className={cn(
						"shrink-0 px-2 @max-[200px]:-order-1",
						!figureOpen && "text-muted-foreground",
					)}
					onClick={onToggleFigure}
				>
					<Workflow aria-hidden />
					<span className="hidden @[360px]:inline">
						{t("latexBuild:figure.title")}
					</span>
				</Button>
			)}
			{onToggleAudit ? (
				<Button
					type="button"
					variant={auditOpen ? "secondary" : "ghost"}
					size="sm"
					aria-pressed={auditOpen}
					aria-label={
						auditAlerts > 0
							? `${t("citationAudit:auditTitle")} (${auditAlerts})`
							: t("citationAudit:auditTitle")
					}
					title={t("citationAudit:auditTitle")}
					className={cn("shrink-0 px-2", !auditOpen && "text-muted-foreground")}
					onClick={onToggleAudit}
				>
					<span className="relative inline-flex shrink-0 items-center">
						<ShieldCheck
							className={cn(
								"size-3.5 shrink-0",
								auditRunning && "animate-pulse text-brand-ink",
							)}
							aria-hidden
						/>
						{auditAlerts > 0 ? (
							<span
								className={cn(
									"relative -top-1.5 -ml-0.5 text-[10px] leading-none font-semibold tabular-nums",
									auditBadgeTone,
								)}
							>
								{auditAlerts}
							</span>
						) : null}
					</span>
					<span className="hidden @[515px]:inline">
						{t("citationAudit:auditTitle")}
					</span>
				</Button>
			) : null}
			<span className="min-w-0 flex-1" />
			<div className="flex shrink-0 items-center gap-0.5">
				<Button
					type="button"
					variant="ghost"
					size="sm"
					aria-pressed={historyActive}
					aria-label={t("writing.history")}
					title={t("writing.history")}
					className={cn(
						"shrink-0 text-muted-foreground",
						historyActive && "bg-muted text-foreground",
					)}
					onClick={() =>
						historyActive ? closeWritingHistory() : openWritingHistory()
					}
				>
					<History aria-hidden />
					<span className="hidden @[580px]:inline">{t("writing.history")}</span>
				</Button>
				{!cloud.session && (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className="shrink-0 text-muted-foreground"
						aria-label={
							syncing
								? t("writing.syncing")
								: github
									? t("writing.syncTo", { repo: github.label })
									: t("writing.sync")
						}
						aria-busy={syncing || undefined}
						disabled={syncing}
						onClick={syncProject}
					>
						{syncing ? (
							<LoaderCircle className="animate-spin" aria-hidden />
						) : (
							<SiGithub aria-hidden />
						)}
						<span className="hidden @[660px]:inline">{t("writing.sync")}</span>
					</Button>
				)}
				{accountSurfaceEnabled && vault && writingProject ? (
					<WritingCloudControl
						vault={vault}
						directory={writingProject.directory}
					/>
				) : null}
			</div>
		</div>
	);
}
