/**
 * Compiled PDF (or live TeX preview) pane for a LaTeX writing project.
 */

import { Check, Copy, Download, ExternalLink, Loader2, X } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/ui/button";
import { commands } from "@/generated/bindings";
import { useTexLiveStatusStore } from "@/hooks/use-tex-live-status";
import { normalizePath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import {
	type BackgroundTask,
	backgroundTasksStore,
	cancelBackgroundTask,
} from "@/lib/jobs/background-tasks";
import { localFileToArrayBuffer } from "@/lib/paper/media";
import { callCommand } from "@/lib/platform/ipc";
import { openExternalUrl } from "@/lib/platform/open-external";
import { texBuildStore } from "@/lib/tex/build-state";
import {
	canInstallLatexRuntime,
	installLatexRuntimeInBackground,
	latexDownloadUrl,
	resolveTexPdfPath,
	texCompileStore,
} from "@/lib/tex/compile-store";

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
		void callCommand(() => commands.latexInstallInfo())
			.then((res) => {
				if (!cancelled) {
					setManualCommand(res.manualCommand ?? null);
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
