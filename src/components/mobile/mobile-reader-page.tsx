import { ChevronRight, Info, LoaderCircle } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	loadMobilePaperPdf,
	type MobilePdfCandidate,
	type MobilePdfLoading,
} from "@/components/mobile/mobile-paper-pdf";
import type { MobileReaderMode } from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import {
	ResizableGroup,
	ResizableHandle,
	ResizablePanel,
} from "@/components/ui/resizable";
import { PageSkeleton } from "@/components/ui/skeleton";
import type { PdfDocumentLoadResult } from "@/components/viewer/pdf/types";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { cn } from "@/lib/core/utils";
import { paperRemoteAssetsFromMetadata } from "@/lib/paper";
import type { PaperMetadata } from "@/lib/paper/types";
import { embedPdfDocumentId } from "@/lib/pdf/document-id";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import { OVERLAY_PRIORITY } from "@/lib/shell/overlay-stack";
import { EdgeSwipeBack } from "./mobile-gestures";
import { MobileReaderControls } from "./mobile-reader-controls";
import { MobileReaderNotes, useMobileNotes } from "./mobile-reader-notes";
import type { PinnedPaper } from "./offline-library";
import type { MobileReaderSource, ReaderPdf } from "./reader-source";

const MobilePdfViewer = lazy(() =>
	import("@/components/viewer/pdf/pdf-viewer").then((module) => ({
		default: module.PdfViewer,
	})),
);

type ReaderProps = {
	active: boolean;
	canWrite?: boolean;
	canAgent?: boolean;
	paper: PaperMetadata;
	mode: MobileReaderMode;
	scope: string;
	connected: boolean;
	onModeChange: (mode: MobileReaderMode) => void;
	wide: boolean;
	pin?: PinnedPaper;
	downloadProgress?: number;
	onAsk: (prompt: string, source: MobileReaderSource) => void;
	onDetails: (source?: ReaderPdf) => void;
};

export function MobileReaderPage(props: ReaderProps) {
	const paperKey = JSON.stringify([props.scope, props.paper.id]);
	return <Reader key={paperKey} {...props} paperKey={paperKey} />;
}

function Reader({
	active,
	canWrite,
	canAgent,
	paper,
	mode,
	connected,
	onModeChange,
	onAsk,
	scope,
	paperKey,
	wide,
	pin,
	downloadProgress,
	onDetails,
}: ReaderProps & { paperKey: string }) {
	const split = wide && mode === "notes";
	const covered = !wide && mode === "notes";
	useOverlayRegistration(
		"mobile-reader-notes",
		active && covered,
		() => onModeChange("pdf"),
		{ priority: OVERLAY_PRIORITY.subpage },
	);
	const [target, setTarget] = useState<{ page: number } | null>(null);
	const [version, setVersion] = useState<string>();
	const note = useMobileNotes({
		canWrite,
		paperKey,
		paperPath: paper.path,
		connected,
	});
	const onNote = (value: string) => {
		if (note.saving) return;
		note.edit(`${(note.content ? `${note.content}\n\n` : "") + value}\n\n`);
		onModeChange("notes");
		requestAnimationFrame(() => {
			const el = note.editor.current;
			if (!el) return;
			el.focus({ preventScroll: true });
			el.scrollIntoView({ block: "nearest" });
			el.setSelectionRange(el.value.length, el.value.length);
			el.scrollTop = el.scrollHeight;
		});
	};
	const notes = (
		<MobileReaderNotes
			active={active && (covered || split)}
			note={note}
			title={paper.title}
			version={version}
			onJump={(page) => {
				setTarget({ page });
				if (!wide) onModeChange("pdf");
			}}
		/>
	);
	return (
		<section className="relative h-full min-h-0">
			<ResizableGroup orientation="horizontal" className="h-full">
				<ResizablePanel id="reader" minSize={split ? 520 : undefined}>
					<div
						inert={covered}
						className={cn(
							"flex h-full min-w-0 flex-col",
							covered && "invisible",
						)}
					>
						<MobilePdfPreview
							key={pin?.pinnedAt}
							active={active && !covered}
							paper={paper}
							paperKey={paperKey}
							connected={connected}
							scope={scope}
							remoteUrl={paperRemoteAssetsFromMetadata(paper).pdfUrl}
							canAgent={canAgent}
							onAsk={onAsk}
							onNote={onNote}
							saving={note.saving}
							onDetails={onDetails}
							onVersion={setVersion}
							downloadProgress={downloadProgress}
							target={target}
						/>
					</div>
				</ResizablePanel>
				{split && (
					<>
						<ResizableHandle
							data-no-swipe
							className="flex w-3 items-center justify-center bg-muted/50"
						>
							<span className="h-10 w-1 rounded-full bg-foreground/25" />
						</ResizableHandle>
						<ResizablePanel id="notes" minSize={320} defaultSize={360}>
							{notes}
						</ResizablePanel>
					</>
				)}
			</ResizableGroup>
			{covered && (
				<EdgeSwipeBack
					active={active && covered}
					onBack={() => onModeChange("pdf")}
					className="absolute inset-0 z-20 flex min-h-0 flex-col bg-background"
				>
					{notes}
				</EdgeSwipeBack>
			)}
		</section>
	);
}

type PdfPreviewState =
	| { kind: "loading"; loading: MobilePdfLoading }
	| {
			kind: "ready";
			candidate: MobilePdfCandidate;
			versionChanged: boolean;
			onDocumentLoad: (result: PdfDocumentLoadResult) => void;
	  }
	| { kind: "error"; detail?: string; offline?: boolean };

const checkingCache: PdfPreviewState = {
	kind: "loading",
	loading: { phase: "cache" },
};

function MobilePdfPreview({
	active,
	canAgent,
	paper,
	paperKey,
	connected,
	scope,
	onAsk,
	onNote,
	saving,
	remoteUrl,
	onDetails,
	onVersion,
	downloadProgress,
	target,
}: Pick<
	ReaderProps,
	| "active"
	| "paper"
	| "connected"
	| "scope"
	| "onAsk"
	| "canAgent"
	| "onDetails"
	| "downloadProgress"
> & {
	target: { page: number } | null;
	onVersion: (sha256?: string) => void;
	paperKey: string;
	onNote: (text: string) => void;
	saving: boolean;
	remoteUrl: string | null;
}) {
	const { t } = useTranslation("mobile");
	const [state, setState] = useState<PdfPreviewState>(checkingCache);
	const [attempt, setAttempt] = useState(0);
	const path = paper.path;
	const { id } = paper;
	const connectedRef = useRef(connected);
	connectedRef.current = connected;
	const [blockSwipe, setBlockSwipe] = useState(false);
	const docId = `bridge:${encodeURIComponent(paperKey)}`;
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		const load = async (url: string | null, refreshRemote: boolean) => {
			try {
				setState(checkingCache);
				const offline = !connectedRef.current;
				const candidate = await loadMobilePaperPdf({
					remoteUrl: url,
					scope,
					connected: !offline,
					paperId: id,
					paperPath: path,
					signal,
					onLoading: (loading) => {
						if (!signal.aborted) setState({ kind: "loading", loading });
					},
					refreshRemote,
				});
				if (signal.aborted) return;
				if (!candidate) {
					setState({ kind: "error", offline });
					return;
				}
				onVersion(candidate.sha256);
				let settled = false;
				const onDocumentLoad = async (result: PdfDocumentLoadResult) => {
					if (signal.aborted || settled) return;
					settled = true;
					if (result.ok) {
						if (candidate.sha256) {
							try {
								localStorage.setItem(
									`${STORAGE_KEYS.mobilePdfVersionPrefix}${paperKey}`,
									candidate.sha256,
								);
							} catch {
								/* Reading remains available when storage is full. */
							}
						}
						await candidate.cacheAfterOpen?.();
						return;
					}
					await candidate.discardCached?.();
					if (signal.aborted) return;
					if (candidate.source === "remote" && path && !candidate.pinnedAt) {
						// A parser rejection gets one Bridge-only attempt, never
						// another GET. A failed Bridge open is terminal for this run.
						void load(null, false);
					} else {
						setState({ kind: "error", detail: result.message });
					}
				};
				let previous: string | null = null;
				try {
					previous = localStorage.getItem(
						`${STORAGE_KEYS.mobilePdfVersionPrefix}${paperKey}`,
					);
				} catch {
					/* No version history. */
				}
				setState({
					kind: "ready",
					candidate,
					versionChanged: !!(
						previous &&
						candidate.sha256 &&
						previous !== candidate.sha256
					),
					onDocumentLoad: (result) => void onDocumentLoad(result),
				});
			} catch (error) {
				if (!signal.aborted) {
					setState({
						kind: "error",
						detail: error instanceof Error ? error.message : undefined,
					});
				}
			}
		};
		void load(remoteUrl, attempt > 0);
		return () => controller.abort();
	}, [attempt, path, remoteUrl, scope, id, paperKey, onVersion]);

	useEffect(() => {
		if (connected && state.kind === "error" && state.offline)
			setAttempt((current) => current + 1);
	}, [connected, state]);

	const retryLoad = () => {
		setState(checkingCache);
		setAttempt((current) => current + 1);
	};
	const renderError = (detail: string | undefined, retry: () => void) => (
		<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
			<div role="alert">
				<p className="font-medium">
					{!connected
						? t("readerExtra.noDownload")
						: detail && !detail.includes("no local PDF")
							? t("readerExtra.loadFailed")
							: t("reader.pdfUnavailable")}
				</p>
			</div>
			{connected && (
				<Button
					type="button"
					variant="outline"
					className="min-h-11"
					onClick={retry}
				>
					{t("reader.retryPdf")}
				</Button>
			)}
		</div>
	);
	const rendering = <MobilePdfSkeleton loading={{ phase: "render" }} />;
	const candidate = state.kind === "ready" ? state.candidate : null;
	const source: ReaderPdf | undefined = candidate
		? {
				source: candidate.source,
				pdfPath: candidate.pdfPath,
				sha256: candidate.sha256,
				remoteUrl: candidate.source === "remote" ? remoteUrl : null,
			}
		: undefined;
	return (
		<div
			className="flex min-h-0 min-w-0 flex-1 flex-col"
			data-no-swipe={blockSwipe || undefined}
		>
			<button
				type="button"
				data-no-swipe
				onClick={() => onDetails(source)}
				className="flex min-h-11 shrink-0 items-center gap-2 border-b px-4 text-left text-muted-foreground text-sm active:bg-muted"
			>
				<Info className="size-4 shrink-0" />
				<span className="truncate">{t("readerExtra.paperDetails")}</span>
				<span className="ml-auto flex min-w-0 items-center gap-1 truncate text-xs tabular-nums">
					{downloadProgress !== undefined ? (
						<>
							<LoaderCircle className="size-4 motion-safe:animate-spin" />
							{downloadProgress > 0 && `${downloadProgress}%`}
						</>
					) : (
						candidate &&
						(candidate.pinnedAt
							? t("readerDesign.downloaded")
							: t(
									candidate.source === "remote"
										? "readerExtra.publisher"
										: "readerExtra.desktopPdf",
								))
					)}
				</span>
				<ChevronRight className="size-4 shrink-0" />
			</button>
			{state.kind === "ready" && state.versionChanged && (
				<p className="border-b bg-muted px-4 py-2 text-sm" role="status">
					{t("readerExtra.olderVersion")}
				</p>
			)}
			<div className="flex min-h-0 flex-1 flex-col">
				{state.kind === "loading" ? (
					<MobilePdfSkeleton loading={state.loading} />
				) : state.kind === "error" ? (
					renderError(state.detail, retryLoad)
				) : (
					source && (
						<Suspense fallback={rendering}>
							<MobilePdfViewer
								source={null}
								plainViewer
								readingPositionKey={paperKey}
								embeddedTarget={target}
								renderReadingControls={(controls) => (
									<MobileReaderControls
										active={active}
										controls={controls}
										paper={paper}
										saving={saving}
										canAgent={canAgent}
										onAsk={onAsk}
										onNote={onNote}
										source={source}
										docId={embedPdfDocumentId(docId, state.candidate.bytes)}
										paperKey={paperKey}
										onBlockSwipe={setBlockSwipe}
									/>
								)}
								sourceBytes={state.candidate.bytes}
								docId={docId}
								paperRelPath={path || null}
								className="h-full [&_[data-pdf-viewport]]:[scrollbar-width:none] [&_[data-pdf-viewport]::-webkit-scrollbar]:hidden"
								loadingFallback={rendering}
								onDocumentLoad={state.onDocumentLoad}
								renderLoadError={(error) =>
									error.stage === "engine"
										? renderError(error.message, error.retry)
										: rendering
								}
							/>
						</Suspense>
					)
				)}
			</div>
		</div>
	);
}

function MobilePdfSkeleton({ loading }: { loading: MobilePdfLoading }) {
	const { t } = useTranslation("mobile");
	const label = t(`reader.pdfLoading.${loading.phase}`);
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-muted/40">
			<div className="flex shrink-0 flex-wrap items-center justify-center gap-2 px-8 pt-3 text-muted-foreground text-sm">
				<span role="status">{label}</span>
				{loading.phase === "bridge" && (
					<>
						<progress
							aria-label={label}
							max={loading.total}
							value={loading.loaded}
							className="h-2 w-24 accent-primary"
						/>
						<span aria-hidden="true">
							{Math.floor((loading.loaded / loading.total) * 100)}%
						</span>
					</>
				)}
			</div>
			<PageSkeleton />
		</div>
	);
}
