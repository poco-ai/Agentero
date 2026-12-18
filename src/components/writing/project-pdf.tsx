/**
 * Compiled PDF (or live TeX preview) pane for a LaTeX writing project.
 */

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { useTexLiveStatusStore } from "@/hooks/use-tex-live-status";
import { normalizePath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { localFileToArrayBuffer } from "@/lib/paper/media";
import { texBuildStore } from "@/lib/tex/build-state";
import { resolveTexPdfPath } from "@/lib/tex/compile-store";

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

	return (
		<div className="text-muted-foreground flex h-full items-center justify-center px-6 text-center text-sm">
			{pdf.status === "loading"
				? t("writing.previewLoading")
				: t("writing.previewEmpty")}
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
