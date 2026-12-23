/**
 * Headless layout analysis: open a paper PDF off-viewer, run PP-DocLayoutV3,
 * write `{paper}/source/layout.json`. Used after download/import so sidecar is
 * ready before the user opens the paper.
 */

import { PluginRegistry } from "@embedpdf/core";
import { AiManagerPluginPackage } from "@embedpdf/plugin-ai-manager";
import type { DocumentManagerCapability } from "@embedpdf/plugin-document-manager";
import { DocumentManagerPluginPackage } from "@embedpdf/plugin-document-manager";
import {
	type LayoutAnalysisCapability,
	LayoutAnalysisPluginPackage,
} from "@embedpdf/plugin-layout-analysis";
import { RenderPluginPackage } from "@embedpdf/plugin-render";
import type { LayoutWriteTarget } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";

import { findCanonicalPaperPdfPath, localFileToArrayBuffer } from "@/lib/paper";
import { acquireBackgroundPdfEngine } from "@/lib/pdf/background-engine";
import { getPdfAiRuntime } from "@/lib/pdf/layout/ai-runtime";
import {
	assessLayoutReadiness,
	buildLayoutCompleteness,
} from "@/lib/pdf/layout/completeness";
import {
	layoutSidecarBlocksAnalysis,
	readLayoutSidecar,
	writeLayoutIndexFromRaw,
	writeLayoutTextBackfill,
} from "@/lib/pdf/layout/io";
import {
	enrichRawRegionsWithPageText,
	type LayoutJobProgress,
	type LayoutTaskLike,
	type RunLayoutAnalysisOptions,
	runDocumentLayoutAnalysis,
} from "@/lib/pdf/layout/run-analysis";
import { clearLayoutDocumentResult } from "@/lib/pdf/layout/store";

import { captureLayoutTarget } from "@/lib/pdf/layout/write-target";

// Backend callbacks can be active while their rounded display progress is
// unchanged. Coalesce these ticks, but let real activity renew the lease.
const REPEAT_PROGRESS_MS = 60_000;

function createProgressReporter(
	listener: (progress: LayoutJobProgress) => void,
	signal?: AbortSignal,
): (progress: LayoutJobProgress) => void {
	let last: (LayoutJobProgress & { at: number }) | undefined;
	return ({ phase, progress = null }) => {
		if (signal?.aborted) return;
		const at = performance.now();
		if (
			last?.phase === phase &&
			last.progress === progress &&
			at - last.at < REPEAT_PROGRESS_MS
		)
			return;
		last = { phase, progress, at };
		listener({ phase, progress });
	};
}

export type HeadlessLayoutResult = {
	skipped?: string;
	fromCache: boolean;
	summary: string;
	regionCount: number;
};

/**
 * Ensure layout sidecar exists for a paper folder. Hits cache when present
 * unless `force` is set. Opens `{paper}/{id}.pdf` only — never an
 * illustration PDF under `source/assets/`.
 */
export async function analyzePaperLayoutHeadless(opts: {
	paperAbsPath: string;
	jobId?: string;
	target?: LayoutWriteTarget;
	/** Label shown in the background-task toast instead of "Analyzing layout…". */
	paperLabel?: string;
	/** Caller-owned EmbedPDF document id for the viewer UI and diagnostics. */
	documentId?: string;
	/**
	 * Re-run even when `source/layout.json` already has regions. JobCenter
	 * stores this on the task; it has to be read here or a force enqueue
	 * still returns the cached sidecar.
	 */
	force?: boolean;
	signal?: AbortSignal;
	onJobProgress?: RunLayoutAnalysisOptions["onJobProgress"];
}): Promise<HeadlessLayoutResult> {
	const paperAbsPath = opts.paperAbsPath.replace(/[/\\]+$/, "");
	if (opts.signal?.aborted) throw new Error("cancelled");
	const onJobProgress = opts.onJobProgress
		? createProgressReporter(opts.onJobProgress, opts.signal)
		: undefined;
	onJobProgress?.({ phase: i18n.t("viewer:pdf.loading") });

	const target =
		opts.target ?? (await captureLayoutTarget(paperAbsPath, opts.jobId));
	const existing = await readLayoutSidecar(paperAbsPath);
	if (opts.signal?.aborted) throw new Error("cancelled");
	if (existing && layoutSidecarBlocksAnalysis(opts.force, existing)) {
		// Ensure CLI-facing sidebar index exists even on raw-only cache hits.
		try {
			if (opts.signal?.aborted) throw new Error("cancelled");
			await writeLayoutIndexFromRaw(paperAbsPath, existing.regions, target);
		} catch (error) {
			if (opts.signal?.aborted || errorText(error) === "cancelled") {
				throw new Error("cancelled");
			}
			// non-fatal
		}
		return {
			fromCache: true,
			summary: `cached ${existing.regions.length} regions`,
			regionCount: existing.regions.length,
		};
	}

	const pdfPath = await findCanonicalPaperPdfPath(paperAbsPath);
	if (!pdfPath) {
		// Soft-skip: callers may race ahead of DownloadAssets. Re-enqueue after
		// the PDF lands rather than failing the job with "No local PDF".
		return {
			fromCache: false,
			summary: "skipped: no local PDF",
			skipped: "missing-pdf",
			regionCount: 0,
		};
	}
	const buffer = await localFileToArrayBuffer(pdfPath);
	if (!buffer) {
		throw new Error("Failed to read paper PDF");
	}
	if (opts.signal?.aborted) throw new Error("cancelled");

	const { engine, release } = await acquireBackgroundPdfEngine(opts.signal);
	const documentId =
		opts.documentId ?? `headless-layout-${Date.now().toString(36)}`;
	const registry = new PluginRegistry(engine);
	try {
		registry.registerPlugin(DocumentManagerPluginPackage, {});
		registry.registerPlugin(RenderPluginPackage);
		registry.registerPlugin(AiManagerPluginPackage, {
			runtime: getPdfAiRuntime(),
		});
		registry.registerPlugin(LayoutAnalysisPluginPackage, {
			layoutThreshold: 0.3,
			tableStructure: false,
			autoAnalyze: false,
			renderScale: 2,
		});
		await registry.initialize();
		await registry.pluginsReady();
		if (opts.signal?.aborted) throw new Error("cancelled");

		const docPlugin = registry.getPlugin("document-manager");
		const layoutPlugin = registry.getPlugin("layout-analysis");
		if (!docPlugin || !layoutPlugin) {
			throw new Error("Layout plugins failed to register");
		}
		const docCap = (
			docPlugin as unknown as { provides: () => DocumentManagerCapability }
		).provides();
		const layoutCap = (
			layoutPlugin as unknown as { provides: () => LayoutAnalysisCapability }
		).provides();

		const openRes = await docCap
			.openDocumentBuffer({
				buffer,
				documentId,
				name: "layout-analysis",
				autoActivate: true,
			})
			.toPromise();
		const doc = await openRes.task.toPromise();
		const pageCount = doc.pageCount ?? 0;
		if (opts.signal?.aborted) throw new Error("cancelled");

		const scope = layoutCap.forDocument(documentId);
		let forceAnalysis = opts.force === true;
		if (existing && !forceAnalysis && pageCount > 0) {
			const recordedPageCount = existing.source.completeness?.pageCount;
			const highestRegionPage = existing.regions.reduce(
				(max, region) => Math.max(max, region.pageIndex),
				-1,
			);
			const stalePageRange =
				(recordedPageCount != null && recordedPageCount !== pageCount) ||
				highestRegionPage >= pageCount;
			if (stalePageRange) {
				forceAnalysis = true;
			} else {
				const pageSizes = new Map<number, { width: number; height: number }>();
				for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
					const size = doc.pages[pageIndex]?.size;
					pageSizes.set(
						pageIndex,
						size && size.width > 0 && size.height > 0
							? size
							: { width: 0, height: 0 },
					);
				}
				const audited = await enrichRawRegionsWithPageText(
					scope,
					existing.regions,
					pageSizes,
					() => !opts.signal?.aborted && docCap.isDocumentOpen(documentId),
					onJobProgress,
				);
				if (opts.signal?.aborted) throw new Error("cancelled");
				if (!audited.complete) {
					forceAnalysis = true;
				} else {
					const completeness = buildLayoutCompleteness({
						pageCount,
						pageStats: audited.pageStats,
						textLayerComplete: true,
						contentRepairAttempted:
							existing.source.completeness?.contentRepairAttempted === true,
					});
					const wrote = await writeLayoutTextBackfill(
						paperAbsPath,
						existing,
						audited.regions,
						completeness,
						target,
					);
					if (!wrote) {
						forceAnalysis = true;
					} else {
						const readiness = assessLayoutReadiness(completeness);
						if (!readiness.needsContentRepair) {
							await writeLayoutIndexFromRaw(
								paperAbsPath,
								audited.regions,
								target,
							);
							return {
								fromCache: true,
								summary: `audited ${audited.regions.length} regions`,
								regionCount: audited.regions.length,
							};
						} else {
							forceAnalysis = true;
						}
					}
				}
			}
		}
		const summary = await new Promise<string>((resolve, reject) => {
			let settled = false;
			let layoutTask: LayoutTaskLike | null = null;
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				opts.signal?.removeEventListener("abort", onAbort);
				fn();
			};
			function onAbort() {
				layoutTask?.abort({ type: "no-document", message: "cancelled" });
				layoutTask = null;
				finish(() => reject(new Error("cancelled")));
			}
			opts.signal?.addEventListener("abort", onAbort);
			void runDocumentLayoutAnalysis(scope, documentId, {
				openedPdf: { path: pdfPath, buffer },
				paperAbsPath,
				target,
				paperLabel: opts.paperLabel,
				totalPages: pageCount > 0 ? pageCount : null,
				force: forceAnalysis,
				pageSizeAt: (pageIndex) => {
					const size = doc.pages[pageIndex]?.size;
					return size && size.width > 0 && size.height > 0 ? size : null;
				},
				isDocumentOpen: () =>
					!opts.signal?.aborted && docCap.isDocumentOpen(documentId),
				onJobProgress,
				onDone: (s) => finish(() => resolve(s)),
				onError: (message, aborted) => {
					finish(() => {
						if (aborted) reject(new Error("cancelled"));
						else reject(new Error(message));
					});
				},
			})
				.then((task) => {
					layoutTask = task;
					// Cache path: onDone already fired before null return.
					if (task == null && !settled) {
						finish(() => resolve("cached"));
					} else if (task && opts.signal?.aborted) {
						onAbort();
					}
				})
				.catch((e) =>
					finish(() => reject(e instanceof Error ? e : new Error(String(e)))),
				);
		});

		const sidecar = await readLayoutSidecar(paperAbsPath);
		const readiness = assessLayoutReadiness(sidecar?.source.completeness);
		if (
			!sidecar ||
			(readiness.status !== "ready" && readiness.status !== "warning")
		) {
			throw new Error("Layout analysis did not produce a complete sidecar");
		}
		return {
			fromCache: false,
			summary,
			regionCount: sidecar?.regions?.length ?? 0,
		};
	} finally {
		try {
			const docPlugin = registry.getPlugin("document-manager");
			if (docPlugin) {
				const docCap = (
					docPlugin as unknown as {
						provides: () => DocumentManagerCapability;
					}
				).provides();
				await docCap
					.closeDocument(documentId)
					.toPromise()
					.catch(() => undefined);
			}
		} catch {
			// ignore close errors
		}
		try {
			await registry.destroy();
		} catch {
			// ignore
		}
		clearLayoutDocumentResult(documentId);
		release();
	}
}
