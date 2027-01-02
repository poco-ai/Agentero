import type {
	DocumentAnalysisProgress,
	DocumentLayout,
	LayoutAnalysisErrorReason,
	LayoutAnalysisScope,
	LayoutTask,
} from "@embedpdf/plugin-layout-analysis";
import { events, type LayoutWriteTarget } from "@/generated/bindings";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { findCanonicalPaperPdfPath, localFileToArrayBuffer } from "@/lib/paper";
import {
	buildLayoutCompleteness,
	buildLayoutPageStats,
} from "@/lib/pdf/layout/completeness";
import {
	type LayoutSidecarMode,
	layoutSidecarNeedsTextLayer,
	layoutSidecarWasReplaced,
	readLayoutSidecar,
	writeLayoutIndexFromRaw,
	writeLayoutSidecar,
	writeLayoutTextBackfill,
} from "@/lib/pdf/layout/io";
import { mergeCaptionsIntoHosts } from "@/lib/pdf/layout/merge-captions";
import { ensureLayoutModel } from "@/lib/pdf/layout/model";
import {
	buildLayoutDocumentResult,
	regionsFromDocumentLayout,
	summarizeLayoutResult,
} from "@/lib/pdf/layout/normalize";
import {
	invokeLayoutRemoteAnalyzePdf,
	invokeLayoutRemoteCancel,
	paddlePageToRegions,
} from "@/lib/pdf/layout/paddle";
import {
	isRemoteLayoutProvider,
	type RemoteLayoutProviderDescriptor,
} from "@/lib/pdf/layout/providers";
import {
	isLayoutProviderUnavailableError,
	LAYOUT_PROVIDER_UNAVAILABLE_CODE,
	resolveRemoteLayoutProviderChain,
} from "@/lib/pdf/layout/remote-failover";
import {
	setLayoutAnalysisUi,
	setLayoutDocumentResult,
} from "@/lib/pdf/layout/store";
import {
	attachTitlesFromTextRuns,
	enrichCaptionRegionsWithText,
} from "@/lib/pdf/layout/title-text";
import type {
	LayoutAnalysisUiStatus,
	PdfLayoutDocumentResult,
	PdfLayoutRegion,
} from "@/lib/pdf/layout/types";
import { captureLayoutTarget } from "@/lib/pdf/layout/write-target";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { listenEventSafe } from "@/lib/platform/tauri-events";
import { loadSettings } from "@/lib/settings/store";

/** Progress forwarded to a JobCenter executor; `progress: null` is a keepalive. */
export type LayoutJobProgress = { phase: string; progress?: number | null };

export type RunLayoutAnalysisOptions = {
	/** Already opened headless source. */
	openedPdf?: { path: string; buffer: ArrayBuffer };
	/**
	 * When true, ignore `source/layout.json` and re-run PP-DocLayoutV3 (PDF→JSON).
	 * When false (default), load the sidecar if present and only re-run
	 * merge/filter into the sidebar store (JSON→regions).
	 */
	force?: boolean;
	/** Paper folder path; when present, raw layout persists to source/layout.json. */
	paperAbsPath?: string | null;
	target?: LayoutWriteTarget;
	/** PDF page count for progress bar before the first page-complete event. */
	totalPages?: number | null;
	/** Label shown in progress UI instead of the generic "Analyzing layout…". */
	paperLabel?: string;
	/** Optional live document guard for viewer-bound analysis. */
	isDocumentOpen?: () => boolean;
	/**
	 * True PDF page size in points for remote backends (the service renders
	 * pages itself, so sizes cannot come from a local render).
	 */
	pageSizeAt?: (pageIndex: number) => { width: number; height: number } | null;
	onProgress?: (messageStage: DocumentAnalysisProgress) => void;
	/**
	 * Report activity for this run, independently of the shared viewer UI.
	 * Fires for every running stage, numeric or not, so the Host job lease
	 * keeps renewing while local ONNX pages, the text-layer walk, or model
	 * prep are still working.
	 */
	onJobProgress?: (progress: LayoutJobProgress) => void;
	onDone?: (summary: string, total: number) => void;
	onError?: (message: string, aborted: boolean) => void;
};

const MERGING_MESSAGE = "Merging figures & captions…";

/** Structural task shape shared by the local plugin task and the remote task. */
export type LayoutTaskLike = {
	onProgress: (listener: (p: DocumentAnalysisProgress) => void) => void;
	wait: (
		ok: (value: DocumentLayout) => void,
		err: (e: { type?: string; reason?: unknown }) => void,
	) => void;
	abort: (reason: LayoutAnalysisErrorReason) => void;
};

class LayoutDocumentClosedError extends Error {
	constructor() {
		super("document closed");
		this.name = "LayoutDocumentClosedError";
	}
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	if (!error || typeof error !== "object") return "";
	const record = error as Record<string, unknown>;
	if (typeof record.message === "string") return record.message;
	const reason = record.reason;
	if (typeof reason === "string") return reason;
	if (reason && typeof reason === "object") {
		const reasonMessage = (reason as Record<string, unknown>).message;
		if (typeof reasonMessage === "string") return reasonMessage;
	}
	return "";
}

function isPdfDocumentCloseRaceError(error: unknown): boolean {
	return /document (does not|is not|not) open/i.test(errorMessage(error));
}

function isLayoutDocumentClosedError(error: unknown): boolean {
	return (
		error instanceof LayoutDocumentClosedError ||
		isPdfDocumentCloseRaceError(error)
	);
}

function isNoDocumentTaskError(error: { reason?: unknown }): boolean {
	const { reason } = error;
	return (
		reason != null &&
		typeof reason === "object" &&
		(reason as { type?: unknown }).type === "no-document"
	);
}

function assertDocumentOpen(isDocumentOpen?: () => boolean): void {
	if (isDocumentOpen && !isDocumentOpen()) {
		throw new LayoutDocumentClosedError();
	}
}

/** Intra-page phase weight (0–1) so the bar advances within a page. */
function pagePhaseWeight(stage: DocumentAnalysisProgress["stage"]): number {
	switch (stage) {
		case "creating-session":
			return 0.05;
		case "rendering":
			return 0.2;
		case "layout-detection":
			return 0.55;
		case "mapping-coordinates":
			return 0.8;
		case "table-structure":
			return 0.9;
		case "page-complete":
			return 1;
		default:
			return 0.4;
	}
}

function clampProgress(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(100, Math.round(value)));
}

function taskToPromise<T>(task: {
	wait: (ok: (v: T) => void, err: (e: unknown) => void) => void;
}): Promise<T> {
	return new Promise((resolve, reject) => {
		task.wait(resolve, reject);
	});
}

function buildResultFromRawRegions(
	documentId: string,
	rawRegions: PdfLayoutRegion[],
): PdfLayoutDocumentResult {
	return buildLayoutDocumentResult(
		documentId,
		mergeCaptionsIntoHosts(rawRegions),
		rawRegions,
	);
}

/** Prefer plugin page layout; else recover size from point-rect / normalized bbox. */
function estimatePageSizesFromRegions(
	regions: readonly PdfLayoutRegion[],
	scope: LayoutAnalysisScope,
	options: RunLayoutAnalysisOptions,
): Map<number, { width: number; height: number }> {
	const pageSizes = new Map<number, { width: number; height: number }>();
	const pages = new Set(regions.map((r) => r.pageIndex));
	for (let pageIndex = 0; pageIndex < (options.totalPages ?? 0); pageIndex++) {
		pages.add(pageIndex);
	}
	for (const pageIndex of pages) {
		assertDocumentOpen(options.isDocumentOpen);
		const layout = scope.getPageLayout(pageIndex);
		const size = options.pageSizeAt?.(pageIndex) ?? layout?.pageSize;
		if (size && size.width > 0 && size.height > 0) {
			pageSizes.set(pageIndex, size);
			continue;
		}
		// rect (points) / bbox (0–1) ⇒ page size.
		let width = 0;
		let height = 0;
		for (const r of regions) {
			if (r.pageIndex !== pageIndex) continue;
			if (r.bbox.w > 0.02) width = Math.max(width, r.rect.w / r.bbox.w);
			if (r.bbox.h > 0.02) height = Math.max(height, r.rect.h / r.bbox.h);
		}
		// Keep unknown pages in the walk so they cannot be marked complete.
		pageSizes.set(pageIndex, { width, height });
	}
	return pageSizes;
}

/** Pull PDF text layer into caption / body / abstract fields per page. */
export async function enrichRawRegionsWithPageText(
	scope: LayoutAnalysisScope,
	raw: PdfLayoutRegion[],
	pageSizes: Map<number, { width: number; height: number }>,
	isDocumentOpen?: () => boolean,
	onJobProgress?: RunLayoutAnalysisOptions["onJobProgress"],
): Promise<{
	regions: PdfLayoutRegion[];
	complete: boolean;
	pageCount: number;
	pageStats: ReturnType<typeof buildLayoutPageStats>;
}> {
	let next = raw;
	let complete = true;
	const pages = new Set([...pageSizes.keys(), ...raw.map((r) => r.pageIndex)]);
	const textCharsByPage = new Map<number, number>();
	let page = 0;
	for (const pageIndex of pages) {
		assertDocumentOpen(isDocumentOpen);
		page += 1;
		onJobProgress?.({
			phase: i18n.t("viewer:figures.extractingText", {
				page,
				total: pages.size,
			}),
		});
		const pageSize = pageSizes.get(pageIndex);
		if (!pageSize || pageSize.width <= 0 || pageSize.height <= 0) {
			complete = false;
			continue;
		}
		try {
			const textRuns = await taskToPromise(scope.getPageTextRuns(pageIndex));
			assertDocumentOpen(isDocumentOpen);
			const runs = textRuns.runs ?? [];
			textCharsByPage.set(
				pageIndex,
				runs.reduce(
					(total, run) => total + (run.text?.replace(/\s+/g, "").length ?? 0),
					0,
				),
			);
			next = enrichCaptionRegionsWithText(next, pageIndex, runs, pageSize);
		} catch (error) {
			if (
				isLayoutDocumentClosedError(error) ||
				(isDocumentOpen && !isDocumentOpen())
			) {
				throw new LayoutDocumentClosedError();
			}
			complete = false;
		}
	}
	const pageCount = Math.max(
		0,
		pageSizes.size,
		...[...pages].map((pageIndex) => pageIndex + 1),
	);
	return {
		regions: next,
		complete,
		pageCount,
		pageStats: buildLayoutPageStats({
			regions: next,
			pageCount,
			textCharsByPage,
		}),
	};
}

// A viewer can still show in-memory regions. A background job promises both files to CLI and MCP.
async function publishLayoutIndex(
	options: RunLayoutAnalysisOptions,
	regions: readonly PdfLayoutRegion[],
) {
	try {
		await writeLayoutIndexFromRaw(
			options.paperAbsPath,
			regions,
			options.target,
		);
	} catch (error) {
		if (options.target?.jobId) throw error;
		logger.warn("layout index write failed", { error: errorText(error) });
	}
}

/**
 * 1) Extract text on every caption / body / abstract box
 * 2) Assign captionRole (Figure/Table/Algorithm/subpanel)
 * 3) Merge by role + geometry
 * 4) Fill host titles from titleBbox if needed
 */
async function buildTextAwareResult(
	scope: LayoutAnalysisScope,
	documentId: string,
	docLayout: DocumentLayout,
	{ force, isDocumentOpen, onJobProgress }: RunLayoutAnalysisOptions,
): Promise<{
	rawRegions: PdfLayoutRegion[];
	result: PdfLayoutDocumentResult;
	completeness: ReturnType<typeof buildLayoutCompleteness>;
}> {
	assertDocumentOpen(isDocumentOpen);
	let raw: PdfLayoutRegion[] = regionsFromDocumentLayout(docLayout);

	const pageSizes = new Map<number, { width: number; height: number }>();
	for (const page of docLayout.pages) {
		pageSizes.set(page.pageIndex, page.pageSize);
	}
	const extracted = await enrichRawRegionsWithPageText(
		scope,
		raw,
		pageSizes,
		isDocumentOpen,
		onJobProgress,
	);
	raw = extracted.regions;
	const completeness = buildLayoutCompleteness({
		pageCount: extracted.pageCount,
		pageStats: extracted.pageStats,
		textLayerComplete: extracted.complete,
		contentRepairAttempted: force === true,
	});
	assertDocumentOpen(isDocumentOpen);

	let result = buildResultFromRawRegions(documentId, raw);
	let regions = result.regions;

	// Ensure hosts with titleBbox have title strings.
	const pages = new Set(raw.map((r) => r.pageIndex));
	for (const pageIndex of pages) {
		assertDocumentOpen(isDocumentOpen);
		const pageSize = pageSizes.get(pageIndex);
		if (!pageSize) continue;
		const need = regions.some(
			(r) => r.pageIndex === pageIndex && r.titleBbox && !r.title?.trim(),
		);
		if (!need) continue;
		try {
			const textRuns = await taskToPromise(scope.getPageTextRuns(pageIndex));
			assertDocumentOpen(isDocumentOpen);
			regions = attachTitlesFromTextRuns(
				regions,
				pageIndex,
				textRuns.runs ?? [],
				pageSize,
			);
			result = buildLayoutDocumentResult(documentId, regions, raw);
		} catch (error) {
			if (
				isLayoutDocumentClosedError(error) ||
				(isDocumentOpen && !isDocumentOpen())
			) {
				throw new LayoutDocumentClosedError();
			}
			// ignore
		}
	}

	return { rawRegions: raw, result, completeness };
}

/**
 * Shared analyze-all-pages runner for toolbar + PdfViewerHandle + figures panel.
 * Awaits Host XDG model ensure (ModelScope → HuggingFace) before analysis.
 */
export async function runDocumentLayoutAnalysis(
	scope: LayoutAnalysisScope,
	documentId: string,
	options: RunLayoutAnalysisOptions = {},
): Promise<LayoutTaskLike | null> {
	const started = performance.now();
	const onDone = options.onDone;
	options = {
		...options,
		target: options.target ?? (await captureLayoutTarget(options.paperAbsPath)),
		onDone: (summary, count) => {
			logger.info("pdf.layout.complete", {
				documentId,
				duration_ms: Math.round(performance.now() - started),
			});
			onDone?.(summary, count);
		},
	};

	/** Publish per-run progress first; the UI is only a shared projection. */
	const paperKey = options.paperAbsPath ?? null;
	const setUi = (ui: LayoutAnalysisUiStatus, jobPhase?: string) => {
		if (ui.stage === "running") {
			// The Host renews the renderer lease on any non-terminal report, so
			// indeterminate stages (progress: null) must reach it too.
			options.onJobProgress?.({
				phase: jobPhase ?? ui.message,
				progress: typeof ui.progress === "number" ? ui.progress : null,
			});
		}
		setLayoutAnalysisUi(ui, documentId, paperKey);
	};

	const cancelClosedDocument = () => {
		setUi({ stage: "cancelled" });
		options.onError?.("document closed", true);
	};
	if (options.isDocumentOpen && !options.isDocumentOpen()) {
		cancelClosedDocument();
		return null;
	}

	// Default path: JSON→sidebar re-merge from layout.json (no ONNX).
	// `force` skips this and re-runs PDF→JSON via PP-DocLayoutV3.
	if (!options.force && options.paperAbsPath) {
		const cached = await readLayoutSidecar(options.paperAbsPath);
		if (options.isDocumentOpen && !options.isDocumentOpen()) {
			cancelClosedDocument();
			return null;
		}
		if (cached) {
			try {
				// No textLayerExtracted flag: walk the text layer once, including
				// boxes that already have text, then write it back. A flagged
				// sidecar only merges in memory and does not show analyzing.
				const needsText = layoutSidecarNeedsTextLayer(cached);
				if (needsText) {
					setUi({
						stage: "running",
						message: "Rebuilding from cached layout…",
						progress: null,
					});
				}
				const extracted = needsText
					? await enrichRawRegionsWithPageText(
							scope,
							cached.regions,
							estimatePageSizesFromRegions(cached.regions, scope, options),
							options.isDocumentOpen,
							options.onJobProgress,
						)
					: null;
				const raw = extracted?.regions ?? cached.regions;
				const completeness = extracted
					? buildLayoutCompleteness({
							pageCount: extracted.pageCount,
							pageStats: extracted.pageStats,
							textLayerComplete: extracted.complete,
							contentRepairAttempted:
								cached.source.completeness?.contentRepairAttempted === true,
						})
					: cached.source.completeness;
				if (options.isDocumentOpen && !options.isDocumentOpen()) {
					cancelClosedDocument();
					return null;
				}
				// A force re-run can replace layout.json while this merge is
				// still on the previous parse. Publishing that parse would put
				// the stale regions back into the open viewer's store.
				const latest = await readLayoutSidecar(options.paperAbsPath);
				if (
					layoutSidecarWasReplaced(
						cached.source.generatedAt,
						latest?.source.generatedAt,
					)
				) {
					return null;
				}
				if (options.isDocumentOpen && !options.isDocumentOpen()) {
					cancelClosedDocument();
					return null;
				}
				// Always re-run merge/filter so algorithm tweaks apply without ONNX.
				const result = buildResultFromRawRegions(documentId, raw);
				// A finished text walk is written back onto this same parse. A newer
				// sidecar (mode, generatedAt, or box geometry) is left untouched.
				if (needsText && extracted?.complete) {
					try {
						const wrote = await writeLayoutTextBackfill(
							options.paperAbsPath,
							cached,
							raw,
							completeness,
							options.target,
						);
						if (!wrote) {
							logger.warn(
								"layout text backfill skipped; sidecar parse changed",
							);
						}
					} catch (error) {
						logger.warn("layout text backfill failed", {
							error: errorText(error),
						});
					}
				}
				await publishLayoutIndex(options, raw);
				setLayoutDocumentResult(result);
				const summary = summarizeLayoutResult(result);
				setUi({
					stage: "done",
					message: summary,
					total: result.regions.length,
				});
				console.info("[layout-analysis]", {
					documentId,
					summary,
					cache: true,
					regions: result.regions,
				});
				options.onDone?.(summary, result.regions.length);
				return null;
			} catch (error) {
				if (
					isLayoutDocumentClosedError(error) ||
					(options.isDocumentOpen && !options.isDocumentOpen())
				) {
					cancelClosedDocument();
					return null;
				}
				throw error;
			}
		}
	}

	const analyzingMessage =
		options.paperLabel?.trim() || i18n.t("viewer:figures.analyzing");

	// Remote layout backend (Settings → Layout): whole-PDF async job.
	// Falls back to local ONNX when the paper folder / page count is unknown.
	const candidates = resolveRemoteLayoutProviderChain(loadSettings().layout);
	const provider = candidates[0];
	if (
		provider &&
		isRemoteLayoutProvider(provider) &&
		options.paperAbsPath &&
		typeof options.totalPages === "number" &&
		options.totalPages > 0
	) {
		setUi({ stage: "running", message: analyzingMessage, progress: null });
		return startRemoteLayoutAnalysis(candidates, scope, documentId, options, {
			paperAbsPath: options.paperAbsPath,
			totalPages: Math.floor(options.totalPages),
			analyzingMessage,
			cancelClosedDocument,
			setUi,
		});
	}

	setUi(
		{ stage: "running", message: analyzingMessage, progress: null },
		options.onJobProgress
			? i18n.t("viewer:pdf.layout.preparingModel")
			: undefined,
	);
	try {
		const s = await ensureLayoutModel();
		if (s && !s.ready) {
			logger.warn("layout model ensure returned not ready", s);
		}
	} catch (e) {
		const message = errorText(e);
		logger.warn("layout model ensure failed", { error: message });
		setUi({ stage: "error", message });
		options.onError?.(message, false);
		// Return a no-op style task: rethrow by starting nothing — callers need a task.
		// Fall through only if we still want plugin fallback; fail closed here.
		throw e;
	}

	let knownTotal =
		typeof options.totalPages === "number" && options.totalPages > 0
			? Math.floor(options.totalPages)
			: null;
	let completedPages = 0;

	setUi({
		stage: "running",
		message: analyzingMessage,
		progress: 0,
		completed: 0,
		total: knownTotal ?? undefined,
	});

	let task: LayoutTask<DocumentLayout, DocumentAnalysisProgress>;
	try {
		assertDocumentOpen(options.isDocumentOpen);
		task = scope.analyzeAllPages({ force: options.force });
	} catch (error) {
		if (
			isLayoutDocumentClosedError(error) ||
			(options.isDocumentOpen && !options.isDocumentOpen())
		) {
			cancelClosedDocument();
			return null;
		}
		throw error;
	}

	task.onProgress((p) => {
		if (options.isDocumentOpen && !options.isDocumentOpen()) {
			task.abort({ type: "no-document", message: "document closed" });
			return;
		}
		options.onProgress?.(p);
		// Overall document progress for Figures rail + background-tasks panel:
		// model prep 0–5%, pages 5–98%, merge 99% (set below), done 100%.
		const message = analyzingMessage;
		let progress: number | null = knownTotal && knownTotal > 0 ? 0 : null;
		let page: number | undefined;

		const pageProgress = (pageIndex: number, phase: number) => {
			if (knownTotal && knownTotal > 0) {
				return clampProgress(5 + ((pageIndex + phase) / knownTotal) * 93);
			}
			return clampProgress(Math.min(95, 5 + (pageIndex + 0.5) * 4));
		};

		switch (p.stage) {
			case "downloading-model": {
				// Host may still be writing the file; plugin loads via agentero-model://.
				// Map model download into the first 5% so the bar never jumps to 100%
				// before page analysis starts.
				const pct = p.total > 0 ? (p.loaded / p.total) * 100 : 0;
				progress = clampProgress((pct / 100) * 5);
				break;
			}
			case "creating-session":
				progress = 5;
				break;
			case "rendering":
			case "layout-detection":
			case "mapping-coordinates":
			case "table-structure": {
				// Keep a stable "Analyzing layout…" message; page progress is
				// shown via progress bar + page counters in the figures panel.
				page = p.pageIndex + 1;
				progress = pageProgress(p.pageIndex, pagePhaseWeight(p.stage));
				break;
			}
			case "page-complete":
				if (p.total > 0) knownTotal = p.total;
				completedPages = p.completed;
				page = p.pageIndex + 1;
				progress =
					p.total > 0 ? clampProgress(5 + (p.completed / p.total) * 93) : null;
				break;
			default:
				break;
		}

		setUi(
			{
				stage: "running",
				message,
				progress,
				page,
				completed: completedPages,
				total: knownTotal ?? undefined,
			},
			// Large PDFs can process several pages at the same rounded percent.
			options.onJobProgress && page != null && knownTotal != null
				? i18n.t("viewer:figures.progressPages", { page, total: knownTotal })
				: undefined,
		);
	});

	task.wait(
		(docLayout) => {
			if (options.isDocumentOpen && !options.isDocumentOpen()) {
				cancelClosedDocument();
				return;
			}
			setUi({
				stage: "running",
				message: MERGING_MESSAGE,
				progress: 99,
				page: knownTotal ?? completedPages,
				completed: knownTotal ?? completedPages,
				total: knownTotal ?? undefined,
			});
			void buildTextAwareResult(scope, documentId, docLayout, options)
				.then(async ({ rawRegions, result, completeness }) => {
					if (options.isDocumentOpen && !options.isDocumentOpen()) {
						cancelClosedDocument();
						return;
					}
					try {
						await writeLayoutSidecar(
							options.paperAbsPath,
							rawRegions,
							"embedpdf-layout",
							{ completeness, target: options.target },
						);
					} catch (e) {
						if (options.target?.jobId) throw e;
						const message = errorText(e);
						logger.warn("layout sidecar write failed", { error: message });
					}
					await publishLayoutIndex(options, rawRegions);
					setLayoutDocumentResult(result);
					const summary = summarizeLayoutResult(result);
					setUi({
						stage: "done",
						message: summary,
						total: result.regions.length,
					});
					console.info("[layout-analysis]", {
						documentId,
						summary,
						regions: result.regions,
					});
					options.onDone?.(summary, result.regions.length);
				})
				.catch((err) => {
					if (
						isLayoutDocumentClosedError(err) ||
						(options.isDocumentOpen && !options.isDocumentOpen())
					) {
						cancelClosedDocument();
						return;
					}
					const message = errorText(err);
					setUi({ stage: "error", message });
					options.onError?.(message, false);
				});
		},
		(error) => {
			if (
				error.type === "abort" ||
				isNoDocumentTaskError(error) ||
				isPdfDocumentCloseRaceError(error) ||
				(options.isDocumentOpen && !options.isDocumentOpen())
			) {
				setUi({ stage: "cancelled" });
				options.onError?.("cancelled", true);
				return;
			}
			const reason = error.reason;
			const message =
				reason &&
				typeof reason === "object" &&
				"message" in reason &&
				typeof reason.message === "string"
					? reason.message
					: "Layout analysis failed";
			setUi({ stage: "error", message });
			options.onError?.(message, false);
		},
	);

	return task;
}

/** Minimal LayoutTask-compatible handle for a remote provider run. */
class RemoteLayoutTask implements LayoutTaskLike {
	private progressListeners: Array<(p: DocumentAnalysisProgress) => void> = [];
	private settled = false;
	private aborted = false;
	private activeRequestId: string | null = null;
	private readonly abortController = new AbortController();
	constructor(private readonly onAbort?: () => void) {}

	setRequestId(requestId: string | null): void {
		this.activeRequestId = requestId;
	}

	get signal(): AbortSignal {
		return this.abortController.signal;
	}

	onProgress(listener: (p: DocumentAnalysisProgress) => void): void {
		this.progressListeners.push(listener);
	}

	wait(
		ok: (value: DocumentLayout) => void,
		err: (e: { type?: string; reason?: unknown }) => void,
	): void {
		this.onSettle = (e) => {
			if (e === "ok") ok({ pages: [] });
			else err(e);
		};
		if (this.settled && this.settleError) {
			this.onSettle(this.settleError);
		} else if (this.settled) {
			this.onSettle("ok");
		}
	}

	abort(reason: LayoutAnalysisErrorReason): void {
		if (this.settled) return;
		this.aborted = true;
		this.abortController.abort(reason);
		const requestId = this.activeRequestId;
		this.activeRequestId = null;
		if (requestId) {
			void invokeLayoutRemoteCancel(requestId).catch((error) => {
				logger.warn("layout remote cancel failed", {
					requestId,
					error: errorText(error),
				});
			});
		}
		this.onAbort?.();
		this.settle({ type: "abort", reason });
	}

	get isAborted(): boolean {
		return this.aborted;
	}

	private onSettle:
		| ((e: "ok" | { type?: string; reason?: unknown }) => void)
		| null = null;
	private settleError: { type?: string; reason?: unknown } | null = null;

	emit(p: DocumentAnalysisProgress): void {
		for (const listener of this.progressListeners) listener(p);
	}

	settle(error?: { type?: string; reason?: unknown }): void {
		if (this.settled) return;
		this.settled = true;
		this.settleError = error ?? null;
		if (this.onSettle) this.onSettle(error ?? "ok");
	}
}

/** Shared tail of both remote runners: enrich → merge → sidecar → store. */
async function finalizeRemoteLayoutRegions(args: {
	scope: LayoutAnalysisScope;
	documentId: string;
	options: RunLayoutAnalysisOptions;
	task: RemoteLayoutTask;
	raw: PdfLayoutRegion[];
	pageSizes: Map<number, { width: number; height: number }>;
	totalPages: number;
	backendLabel: RemoteLayoutProviderDescriptor["id"];
	sidecarMode: LayoutSidecarMode;
	cancelClosedDocument: () => void;
	setUi: (ui: LayoutAnalysisUiStatus) => void;
}): Promise<void> {
	const { scope, documentId, options, task, pageSizes, totalPages, setUi } =
		args;
	if (task.isAborted) return;
	assertDocumentOpen(options.isDocumentOpen);
	setUi({
		stage: "running",
		message: MERGING_MESSAGE,
		progress: 99,
		page: totalPages,
		completed: totalPages,
		total: totalPages,
	});

	const extracted = await enrichRawRegionsWithPageText(
		scope,
		args.raw,
		pageSizes,
		options.isDocumentOpen,
		options.onJobProgress,
	);
	let enriched = extracted.regions;
	const completeness = buildLayoutCompleteness({
		pageCount: totalPages,
		pageStats: extracted.pageStats,
		textLayerComplete: extracted.complete,
		contentRepairAttempted: options.force === true,
	});
	assertDocumentOpen(options.isDocumentOpen);

	let result = buildResultFromRawRegions(documentId, enriched);
	let regions = result.regions;
	for (const pageIndex of pageSizes.keys()) {
		assertDocumentOpen(options.isDocumentOpen);
		const pageSize = pageSizes.get(pageIndex);
		if (!pageSize) continue;
		const need = regions.some(
			(r) => r.pageIndex === pageIndex && r.titleBbox && !r.title?.trim(),
		);
		if (!need) continue;
		try {
			const textRuns = await taskToPromise(scope.getPageTextRuns(pageIndex));
			assertDocumentOpen(options.isDocumentOpen);
			regions = attachTitlesFromTextRuns(
				regions,
				pageIndex,
				textRuns.runs ?? [],
				pageSize,
			);
			result = buildLayoutDocumentResult(documentId, regions, enriched);
		} catch (error) {
			if (
				isLayoutDocumentClosedError(error) ||
				(options.isDocumentOpen && !options.isDocumentOpen())
			) {
				throw new LayoutDocumentClosedError();
			}
			// ignore per-page title failures
		}
	}
	enriched = result.rawRegions;

	try {
		await writeLayoutSidecar(options.paperAbsPath, enriched, args.sidecarMode, {
			model: loadSettings().layout.providerConfigs?.[args.backendLabel]?.model,
			target: options.target,
			completeness,
		});
	} catch (e) {
		if (options.target?.jobId) throw e;
		const message = errorText(e);
		logger.warn("layout sidecar write failed", { error: message });
	}
	await publishLayoutIndex(options, enriched);

	if (options.isDocumentOpen && !options.isDocumentOpen()) {
		args.cancelClosedDocument();
		return;
	}
	setLayoutDocumentResult(result);
	const summary = summarizeLayoutResult(result);
	setUi({ stage: "done", message: summary, total: result.regions.length });
	console.info("[layout-analysis]", {
		documentId,
		summary,
		backend: args.backendLabel,
		regions: result.regions,
	});
	options.onDone?.(summary, result.regions.length);
	task.settle();
}

type RemoteRunDeps = {
	paperAbsPath: string;
	totalPages: number;
	analyzingMessage: string;
	cancelClosedDocument: () => void;
	setUi: (ui: LayoutAnalysisUiStatus) => void;
};

/** Only affects the point `rect` when no real page size is known. */
const CLOUD_FALLBACK_PAGE_SIZE = { width: 595, height: 842 };

function arrayBufferToBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}
	return btoa(binary);
}

export function validateRemoteLayoutPageCount(
	returnedPages: number,
	totalPages: number,
): void {
	if (returnedPages === totalPages) return;
	throw new Error(
		`Layout provider returned ${returnedPages}/${totalPages} pages`,
	);
}

/**
 * Remote provider run: upload the whole PDF once as an async job; the Host
 * polls and streams progress events, then per-page boxes come back in one
 * result — no per-page rendering or requests on our side.
 */
function raceWithAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) return Promise.reject(new Error("cancelled"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("cancelled"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

function summarizeProviderFailures(
	failures: ReadonlyArray<{ provider: string; message: string }>,
): string {
	return failures
		.map((f) => `${f.provider}: ${f.message.trim().slice(0, 160)}`)
		.join(" | ");
}

function startRemoteLayoutAnalysis(
	candidates: readonly RemoteLayoutProviderDescriptor[],
	scope: LayoutAnalysisScope,
	documentId: string,
	options: RunLayoutAnalysisOptions,
	deps: RemoteRunDeps,
): RemoteLayoutTask {
	const { paperAbsPath, totalPages, analyzingMessage, setUi } = deps;
	let cancelledReported = false;
	const task = new RemoteLayoutTask(() => {
		if (cancelledReported) return;
		cancelledReported = true;
		setUi({ stage: "cancelled" });
		options.onError?.("cancelled", true);
	});

	void (async () => {
		let unlisten: (() => void) | null = null;
		let currentRequestId: string | null = null;
		try {
			assertDocumentOpen(options.isDocumentOpen);
			const pdfPath =
				options.openedPdf?.path ??
				(await findCanonicalPaperPdfPath(paperAbsPath));
			if (!pdfPath) throw new Error("No local PDF for layout analysis");
			const source =
				options.target && !pdfPath.startsWith("remote:")
					? { path: pdfPath, identity: options.target.identity }
					: null;
			let pdfBase64 = "";
			if (!source) {
				// EmbedPDF can transfer the original ArrayBuffer to its worker.
				const buffer = options.openedPdf?.buffer.byteLength
					? options.openedPdf.buffer
					: await localFileToArrayBuffer(pdfPath);
				if (!buffer) throw new Error("Failed to read paper PDF");
				if (buffer.byteLength > 72 * 1024 * 1024)
					throw new Error("layout_remote: PDF too large");
				pdfBase64 = arrayBufferToBase64(buffer);
			}
			assertDocumentOpen(options.isDocumentOpen);

			// Host emits job progress (upload → pending/running → download).
			if (isTauri()) {
				const offProgress = listenEventSafe(
					events.layoutRemoteProgress,
					(p) => {
						if (
							task.isAborted ||
							!currentRequestId ||
							p.requestId !== currentRequestId
						) {
							return;
						}
						const known =
							typeof p.totalPages === "number" && p.totalPages > 0
								? p.totalPages
								: totalPages;
						const done =
							typeof p.extractedPages === "number" ? p.extractedPages : 0;
						// A >=200-page MinerU cloud run is split into page-range
						// jobs. Keep the bar cumulative across segments and name
						// the current slice instead of restarting per upload.
						const segmented =
							typeof p.segmentTotal === "number" &&
							p.segmentTotal > 1 &&
							typeof p.segmentIndex === "number" &&
							p.segmentIndex > 0;
						const progress = segmented
							? clampProgress(3 + (done / known) * 93)
							: p.phase === "uploading"
								? 3
								: p.phase === "downloading" || p.phase === "done"
									? 96
									: clampProgress(6 + (done / known) * 88);
						setUi({
							stage: "running",
							message: segmented
								? i18n.t("viewer:figures.analyzingSegment", {
										index: p.segmentIndex,
										total: p.segmentTotal,
									})
								: analyzingMessage,
							progress,
							page: Math.min(done + 1, known),
							completed: done,
							total: known,
						});
					},
				);
				unlisten = offProgress;
				await offProgress.ready;
			}

			if (task.isAborted) return;
			assertDocumentOpen(options.isDocumentOpen);
			setUi({
				stage: "running",
				message: analyzingMessage,
				progress: 2,
				completed: 0,
				total: totalPages,
			});
			const fileName = pdfPath.split(/[/\\]/).pop() || "paper.pdf";
			const failures: Array<{ provider: string; message: string }> = [];
			let winner: {
				provider: RemoteLayoutProviderDescriptor;
				res: Awaited<ReturnType<typeof invokeLayoutRemoteAnalyzePdf>>;
			} | null = null;

			const canUseBackup = (id: string) => {
				const live = loadSettings().layout;
				return (
					live.backend === candidates[0]?.id &&
					resolveRemoteLayoutProviderChain(live).some((p) => p.id === id)
				);
			};
			for (const [i, candidate] of candidates.entries()) {
				if (task.isAborted) return;
				assertDocumentOpen(options.isDocumentOpen);
				if (i > 0 && !canUseBackup(candidate.id)) {
					throw new Error(summarizeProviderFailures(failures));
				}
				const requestId = `layout-remote-${documentId}-${crypto.randomUUID()}`;
				currentRequestId = requestId;
				task.setRequestId(requestId);
				try {
					const res = await raceWithAbort(
						invokeLayoutRemoteAnalyzePdf({
							provider: candidate.id,
							pdfBase64,
							source,
							fileName,
							requestId,
							pageCount: totalPages,
						}),
						task.signal,
					);
					assertDocumentOpen(options.isDocumentOpen);
					if (task.isAborted) return;
					validateRemoteLayoutPageCount(res.pages.length, totalPages);
					winner = { provider: candidate, res };
					break;
				} catch (error) {
					if (
						task.isAborted ||
						isLayoutDocumentClosedError(error) ||
						(options.isDocumentOpen && !options.isDocumentOpen())
					) {
						throw error;
					}
					const message = errorText(error);
					failures.push({ provider: candidate.id, message });
					const next = candidates[i + 1];
					if (
						next &&
						isLayoutProviderUnavailableError(error) &&
						canUseBackup(next.id)
					) {
						logger.warn(
							"layout remote provider unavailable; switching to backup provider",
							{
								from: candidate.id,
								to: next.id,
								code: LAYOUT_PROVIDER_UNAVAILABLE_CODE,
							},
						);
						setUi({
							stage: "running",
							message: i18n.t("viewer:figures.switchingProvider", {
								from: i18n.t(`settings:layout.backend.${candidate.id}`, {
									defaultValue: candidate.id,
								}),
								to: i18n.t(`settings:layout.backend.${next.id}`, {
									defaultValue: next.id,
								}),
							}),
							progress: 2,
							completed: 0,
							total: totalPages,
						});
						continue;
					}
					if (failures.length === 1) throw error;
					throw new Error(summarizeProviderFailures(failures));
				}
			}

			unlisten?.();
			unlisten = null;
			currentRequestId = null;
			task.setRequestId(null);
			assertDocumentOpen(options.isDocumentOpen);
			if (task.isAborted || !winner) return;

			const raw: PdfLayoutRegion[] = [];
			const pageSizes = new Map<number, { width: number; height: number }>();
			for (let pageIndex = 0; pageIndex < totalPages; pageIndex++) {
				const pluginSize = scope.getPageLayout(pageIndex)?.pageSize;
				const injected = options.pageSizeAt?.(pageIndex) ?? null;
				const size =
					pluginSize && pluginSize.width > 0 && pluginSize.height > 0
						? pluginSize
						: injected && injected.width > 0 && injected.height > 0
							? injected
							: CLOUD_FALLBACK_PAGE_SIZE;
				pageSizes.set(pageIndex, size);
				const page = winner.res.pages[pageIndex];
				if (!page) continue;
				raw.push(
					...paddlePageToRegions({
						page,
						pageIndex,
						pageWidth: size.width,
						pageHeight: size.height,
						idPrefix: winner.provider.id,
					}),
				);
			}

			await finalizeRemoteLayoutRegions({
				scope,
				documentId,
				options,
				task,
				raw,
				pageSizes,
				totalPages,
				backendLabel: winner.provider.id,
				sidecarMode: winner.provider.sidecarMode,
				cancelClosedDocument: deps.cancelClosedDocument,
				setUi,
			});
		} catch (error) {
			if (task.isAborted) return;
			if (
				isLayoutDocumentClosedError(error) ||
				(options.isDocumentOpen && !options.isDocumentOpen())
			) {
				deps.cancelClosedDocument();
				task.settle({
					type: "abort",
					reason: { type: "no-document", message: "document closed" },
				});
				return;
			}
			const message = errorText(error);
			setUi({ stage: "error", message });
			options.onError?.(message, false);
			task.settle({ type: "error", reason: { message } });
		} finally {
			currentRequestId = null;
			task.setRequestId(null);
			unlisten?.();
		}
	})();

	return task;
}
