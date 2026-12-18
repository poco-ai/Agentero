/**
 * Writing canvas: one project's source beside its PDF.
 * The reading dock stays mounted underneath and is not shown here.
 */

import { Check, Copy, Download, ExternalLink, Loader2, X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import {
	ResizableGroup,
	ResizableHandle,
	ResizablePanel,
} from "@/components/ui/resizable";
import { WritingFileTabs } from "@/components/writing/writing-file-tabs";
import { WritingHistory } from "@/components/writing/writing-history";
import { WritingPdfBar } from "@/components/writing/writing-pdf-bar";
import { WritingSyncButtons } from "@/components/writing/writing-sync-buttons";
import { WritingSyncTab } from "@/components/writing/writing-sync-tab";
import { useVaultStore, useWritingStore } from "@/hooks/use-app-stores";
import { usePersistedSplit } from "@/hooks/use-persisted-layout";
import { useTexRoot } from "@/hooks/use-tex-root";
import {
	type BackgroundTask,
	backgroundTasksStore,
	cancelBackgroundTask,
} from "@/lib/core/background-tasks";
import { commands } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/core/notify";
import { openExternalUrl } from "@/lib/core/open-external";
import { normalizePath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { localFileToArrayBuffer } from "@/lib/paper/media";
import { texBuildStore } from "@/lib/tex/build-state";
import { useTexLiveStatusStore } from "@/lib/tex-live/status";
import { readVaultFile } from "@/lib/vault";
import { persistTextFile } from "@/lib/workspace/persistence";
import {
	canInstallLatexRuntime,
	installLatexRuntimeInBackground,
	latexDownloadUrl,
	resolveTexPdfPath,
	texCompileStore,
} from "@/lib/workspace/tex-compile";
import { compileTexOnManualSave } from "@/lib/workspace/viewer-actions";
import { writingFileReloadStore } from "@/lib/writing/history";
import { selectManuscript } from "@/lib/writing/store";

const TextEditor = lazy(() =>
	import("@/components/viewer/text-editor").then((mod) => ({
		default: mod.TextEditor,
	})),
);
const PdfViewer = lazy(() =>
	import("@/components/viewer/pdf/pdf-viewer").then((mod) => ({
		default: mod.PdfViewer,
	})),
);
const TexLiveViewer = lazy(() =>
	import("@/components/viewer/texlive/tex-live-viewer").then((mod) => ({
		default: mod.TexLiveViewer,
	})),
);

type PdfState = {
	status: "loading" | "ready" | "missing";
	bytes: ArrayBuffer | null;
	path: string | null;
};

export function WritingDesk() {
	const { t } = useTranslation(["sidebar", "app"]);
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const activeRoot = useWritingStore((s) => s.activeRoot);
	const compileRoot = useTexRoot(activeRoot);
	const activeFile = useWritingStore((s) => s.activeFile);
	const discovered = useWritingStore((s) => s.manuscripts);
	const discovering = useWritingStore((s) => s.discovering);
	const historyActive = useWritingStore((s) => s.historyActive);
	const syncActive = useWritingStore((s) => s.syncActive);
	const { initialPrimaryPct, initialSecondaryPct, handleLayoutChanged } =
		usePersistedSplit("texSplitRatio", "writing-editor", 58);
	const [splitPosition, setSplitPosition] = useState(initialPrimaryPct);
	const [liveRoot, setLiveRoot] = useState<string | null>(null);
	const livePreview = activeRoot != null && liveRoot === activeRoot;
	const fallbackRoot =
		activeRoot || discovering ? null : (discovered[0]?.rootFile ?? null);

	useEffect(() => {
		if (!vaultPath || activeRoot || !fallbackRoot) return;
		selectManuscript(fallbackRoot);
	}, [vaultPath, activeRoot, fallbackRoot]);

	if (!vaultPath) return null;
	if (!activeRoot) {
		if (fallbackRoot) return null;
		return (
			<div className="mx-auto flex h-full w-full max-w-sm flex-col justify-center gap-3 px-6">
				<p className="text-muted-foreground text-sm">
					{discovering ? t("writing.loading") : t("writing.emptyTitle")}
				</p>
			</div>
		);
	}

	return (
		<div className="relative h-full min-h-0">
			<ResizableGroup
				orientation="horizontal"
				className="h-full min-h-0"
				onLayoutChange={(layout) =>
					setSplitPosition(layout["writing-editor"] ?? initialPrimaryPct)
				}
				onLayoutChanged={handleLayoutChanged}
			>
				<ResizablePanel
					id="writing-editor"
					defaultSize={String(initialPrimaryPct)}
					minSize="24"
					className="min-h-0 min-w-0"
				>
					<div className="flex h-full min-h-0 min-w-0 flex-col">
						<div className="flex h-9 shrink-0 items-stretch border-b border-border bg-muted/70">
							<WritingFileTabs />
						</div>
						<div className="flex min-h-0 min-w-0 flex-1 flex-col">
							{historyActive ? (
								<WritingHistory />
							) : syncActive ? (
								<WritingSyncTab vaultPath={vaultPath} />
							) : activeFile ? (
								<Suspense
									fallback={
										<p className="text-muted-foreground px-3 py-2 text-sm">
											{t("writing.loadingFiles")}
										</p>
									}
								>
									<ProjectEditor path={activeFile} />
								</Suspense>
							) : null}
						</div>
					</div>
				</ResizablePanel>
				<ResizableHandle className="z-30" />
				<ResizablePanel
					id="writing-pdf"
					defaultSize={String(initialSecondaryPct)}
					minSize="20"
					className="min-h-0 min-w-0"
				>
					<div className="flex h-full min-h-0 min-w-0 flex-col">
						<div className="flex h-9 shrink-0 items-stretch border-b border-border bg-muted/70">
							<WritingPdfBar
								rootFile={compileRoot ?? activeRoot}
								livePreview={livePreview}
								onLivePreviewChange={(live) =>
									setLiveRoot(live ? activeRoot : null)
								}
							/>
						</div>
						<div className="min-h-0 flex-1">
							<ProjectPdf
								rootFile={compileRoot ?? activeRoot}
								vaultPath={vaultPath}
								livePreview={livePreview}
							/>
						</div>
					</div>
				</ResizablePanel>
			</ResizableGroup>
			{/* Keep controls outside the resize group so its document-level hit testing ignores them. */}
			<WritingSyncButtons activeFile={activeFile} position={splitPosition} />
		</div>
	);
}

function ProjectEditor({ path }: { path: string }) {
	const { t } = useTranslation("sidebar");
	const [diskReload, setDiskReload] = useState(0);
	const [seed, setSeed] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	const reloadToken = useStore(writingFileReloadStore, (state) =>
		state.path === "*" || state.path === normalizePath(path) ? state.token : 0,
	);

	useEffect(() => {
		let cancelled = false;
		const generation = reloadToken;
		setSeed(null);
		setFailed(false);
		void readVaultFile(path)
			.then((text) => {
				if (!cancelled && generation === reloadToken) setSeed(text);
			})
			.catch((error) => {
				if (cancelled) return;
				setFailed(true);
				notifyError(errorText(error));
			});
		return () => {
			cancelled = true;
		};
	}, [path, reloadToken]);

	if (failed) return null;
	if (seed == null) {
		return (
			<p className="text-muted-foreground px-3 py-2 text-sm">
				{t("writing.loadingFiles")}
			</p>
		);
	}

	return (
		<TextEditor
			key={`${path}:${reloadToken}`}
			seed={seed}
			path={path}
			reloadKey={diskReload}
			onReload={(content) => {
				setSeed(content);
				setDiskReload((n) => n + 1);
			}}
			active
			texLiveOwner="writing"
			onPersist={persistTextFile}
			onDirtyChange={() => {}}
			onManualSave={(saved) => {
				void compileTexOnManualSave(saved);
			}}
			hideLintFooter
			className="min-h-0 flex-1"
		/>
	);
}

export function ProjectPdf({
	rootFile,
	vaultPath,
	livePreview,
	active = true,
	instanceId = "writing",
}: {
	rootFile: string;
	vaultPath: string;
	livePreview: boolean;
	active?: boolean;
	instanceId?: string;
}) {
	const { t } = useTranslation("sidebar");
	const rootKey = normalizePath(rootFile);
	const publishedPdf = useStore(
		texBuildStore,
		(state) => state.byRoot[rootKey]?.publishedPdf ?? null,
	);
	const isRunning = useStore(
		texBuildStore,
		(state) => state.byRoot[rootKey]?.status === "running",
	);
	const engines = useStore(texCompileStore, (state) => state.engines);
	const enginesLoading = useStore(
		texCompileStore,
		(state) => state.enginesLoading,
	);
	const latexInstallTask = useStore(backgroundTasksStore, (state) =>
		state.tasks.find(
			(task) =>
				task.kind === "latexInstall" &&
				(task.status === "queued" || task.status === "running"),
		),
	);
	const [pdf, setPdf] = useState<PdfState>({
		status: "loading",
		bytes: null,
		path: null,
	});
	const loadedRef = useRef<{ rootKey: string; revision: number } | null>(null);

	useEffect(() => {
		if (livePreview) {
			loadedRef.current = null;
			return;
		}
		const rootChanged = loadedRef.current?.rootKey !== rootKey;
		const targetRevision = publishedPdf?.revision ?? 0;
		// Never read the PDF on disk while latexmk/pdflatex is rewriting it:
		// keep the last published PDF visible, or wait if switching roots mid-build.
		if (isRunning) {
			if (rootChanged) {
				loadedRef.current = null;
				setPdf({ status: "loading", bytes: null, path: null });
			}
			return;
		}
		// Already showing this root at the latest published build revision:
		// failed or cancelled builds must not re-read disk and clobber the viewer.
		if (!rootChanged && loadedRef.current?.revision === targetRevision) {
			return;
		}
		let cancelled = false;
		setPdf((current) =>
			rootChanged
				? { status: "loading", bytes: null, path: null }
				: { ...current, status: current.bytes ? "ready" : "loading" },
		);
		void (async () => {
			let path: string | null = publishedPdf?.path ?? null;
			if (!path) {
				try {
					path = await resolveTexPdfPath(rootFile);
				} catch {
					path = null;
				}
			}
			if (cancelled) return;
			if (!path) {
				loadedRef.current = { rootKey, revision: targetRevision };
				setPdf((current) =>
					!rootChanged && current.bytes
						? current
						: { status: "missing", bytes: null, path: null },
				);
				return;
			}
			const bytes = await localFileToArrayBuffer(path);
			if (cancelled) return;
			loadedRef.current = { rootKey, revision: targetRevision };
			setPdf((current) =>
				bytes
					? { status: "ready", bytes, path }
					: !rootChanged && current.bytes
						? current
						: { status: "missing", bytes: null, path: null },
			);
		})();
		return () => {
			cancelled = true;
		};
	}, [rootFile, rootKey, publishedPdf, isRunning, livePreview]);

	if (livePreview) {
		return (
			<div className="relative h-full min-h-0">
				<Suspense
					fallback={
						<p className="text-muted-foreground px-3 py-2 text-sm">
							{t("writing.previewLoading")}
						</p>
					}
				>
					<TexLiveViewer rootPath={rootFile} vaultPath={vaultPath} />
				</Suspense>
				<LivePreviewBadge rootPath={rootFile} />
			</div>
		);
	}

	if (pdf.status === "ready" && pdf.bytes && pdf.path) {
		return (
			<Suspense
				fallback={
					<p className="text-muted-foreground px-3 py-2 text-sm">
						{t("writing.previewLoading")}
					</p>
				}
			>
				<PdfViewer
					key={pdf.path}
					source={null}
					sourceBytes={pdf.bytes}
					docId={`${instanceId}:${normalizePath(pdf.path)}`}
					vaultPath={vaultPath}
					isActive={active}
					plainViewer
					showBottomBar
					texRootPath={rootFile}
					pdfPath={pdf.path}
					syncTexScope="writing"
					className="h-full w-full"
				/>
			</Suspense>
		);
	}

	if (pdf.status === "missing" && !enginesLoading && engines.length === 0) {
		return <MissingLatexEmptyState installTask={latexInstallTask} />;
	}

	return (
		<div className="text-muted-foreground flex h-full items-center justify-center px-6 text-center text-sm">
			{pdf.status === "loading"
				? t("writing.previewLoading")
				: t("writing.previewEmpty")}
		</div>
	);
}

function MissingLatexEmptyState({
	installTask,
}: {
	installTask: BackgroundTask | undefined;
}) {
	const { t } = useTranslation(["sidebar", "app"]);
	const canInstall = canInstallLatexRuntime();
	const [manualCommand, setManualCommand] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!canInstall) return;
		let cancelled = false;
		void commands
			.latexInstallInfo()
			.then((res) => {
				if (!cancelled && res.ok) {
					setManualCommand(res.data?.manualCommand ?? null);
				}
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [canInstall]);

	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), 1800);
		return () => window.clearTimeout(timer);
	}, [copied]);

	const installing = Boolean(installTask);
	const copyCommand = async () => {
		if (!manualCommand) return;
		try {
			await navigator.clipboard.writeText(manualCommand);
			setCopied(true);
		} catch {
			// Ignore clipboard failures in restricted environments.
		}
	};

	return (
		<div className="flex h-full items-center justify-center px-6">
			<div className="w-full max-w-md space-y-3 text-center">
				<div className="space-y-1">
					<p className="font-medium text-foreground text-sm">
						{t("fileTree.noLatexEngine")}
					</p>
					<p className="text-muted-foreground text-xs leading-relaxed">
						{canInstall
							? t("fileTree.installTinyTexHint")
							: t("fileTree.downloadLatexHint")}
					</p>
				</div>
				{canInstall ? (
					<>
						<div className="flex items-center justify-center gap-2">
							<Button
								type="button"
								size="sm"
								disabled={installing}
								onClick={() => {
									void installLatexRuntimeInBackground();
								}}
							>
								{installing ? (
									<Loader2 className="animate-spin" aria-hidden />
								) : (
									<Download aria-hidden />
								)}
								{installing
									? installTask?.detail || t("fileTree.installingTinyTex")
									: t("fileTree.installTinyTex")}
							</Button>
							{installTask ? (
								<Button
									type="button"
									size="icon-sm"
									variant="ghost"
									aria-label={t("app:tasks.cancel")}
									title={t("app:tasks.cancel")}
									disabled={installTask.cancelPending}
									onClick={() => cancelBackgroundTask(installTask.id)}
								>
									<X aria-hidden />
								</Button>
							) : null}
						</div>
						{manualCommand ? (
							<div className="flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2.5 py-1.5 text-left">
								<code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-muted-foreground">
									{manualCommand}
								</code>
								<Button
									type="button"
									size="icon-sm"
									variant="ghost"
									className="shrink-0"
									aria-label={t("fileTree.copyInstallCommand")}
									title={t("fileTree.copyInstallCommand")}
									onClick={() => {
										void copyCommand();
									}}
								>
									{copied ? (
										<Check className="text-emerald-600" aria-hidden />
									) : (
										<Copy aria-hidden />
									)}
								</Button>
							</div>
						) : null}
					</>
				) : (
					<div className="flex items-center justify-center">
						<Button
							type="button"
							size="sm"
							variant="outline"
							onClick={() => openExternalUrl(latexDownloadUrl())}
						>
							<ExternalLink aria-hidden />
							{t("fileTree.downloadLatex")}
						</Button>
					</div>
				)}
			</div>
		</div>
	);
}

function LivePreviewBadge({ rootPath }: { rootPath: string }) {
	const { t } = useTranslation("sidebar");
	const status = useTexLiveStatusStore(
		(state) => state.byRoot[rootPath]?.status ?? "starting",
	);
	return (
		<div
			role="status"
			className="pointer-events-none absolute top-2 right-5 z-10 flex items-center gap-1.5 rounded-md border border-border/70 bg-background/85 px-2 py-1 text-[11px] text-muted-foreground shadow-raised backdrop-blur"
		>
			<span
				className={cn(
					"size-1.5 rounded-full",
					status === "live"
						? "bg-emerald-500"
						: status === "failed"
							? "bg-red-500"
							: "bg-amber-500",
				)}
				aria-hidden
			/>
			{t("fileTree.liveCompile")}
		</div>
	);
}
