import { Info } from "lucide-react";
import {
	lazy,
	Suspense,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
	loadMobilePaperPdf,
	type MobilePdfCandidate,
	type MobilePdfLoading,
} from "@/components/mobile/mobile-paper-pdf";
import type { MobileReaderMode } from "@/components/mobile/types";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { PageSkeleton } from "@/components/ui/skeleton";
import type { PdfDocumentLoadResult } from "@/components/viewer/pdf/types";
import { cn } from "@/lib/core/utils";
import { paperRemoteAssetsFromMetadata } from "@/lib/paper";
import { tagName } from "@/lib/paper/tags";
import type { PaperMetadata } from "@/lib/paper/types";
import { MobileReaderControls } from "./mobile-reader-controls";
import { MobileReaderNotes, useMobileNotes } from "./mobile-reader-notes";

const MobilePdfViewer = lazy(() =>
	import("@/components/viewer/pdf/pdf-viewer").then((module) => ({
		default: module.PdfViewer,
	})),
);

// Match Tailwind's md breakpoint: wide screens show both panes, while narrow
// screens switch to notes without discarding the open document.
const WIDE_READER_QUERY = "(min-width: 48rem)";
function subscribeToReaderWidth(onChange: () => void) {
	const media = window.matchMedia(WIDE_READER_QUERY);
	media.addEventListener("change", onChange);
	return () => media.removeEventListener("change", onChange);
}
function isWideReader() {
	return window.matchMedia(WIDE_READER_QUERY).matches;
}

type ReaderProps = {
	canWrite?: boolean;
	canAgent?: boolean;
	paper: PaperMetadata;
	mode: MobileReaderMode;
	scope: string;
	connected: boolean;
	onModeChange: (mode: MobileReaderMode) => void;
	onAsk: (prompt: string) => void;
};

export function MobileReaderPage(props: ReaderProps) {
	const paperKey = JSON.stringify([props.scope, props.paper.id]);
	return <Reader key={paperKey} {...props} paperKey={paperKey} />;
}

function Reader({
	canWrite,
	canAgent,
	paper,
	mode,
	connected,
	onModeChange,
	onAsk,
	scope,
	paperKey,
}: ReaderProps & { paperKey: string }) {
	const wide = useSyncExternalStore(subscribeToReaderWidth, isWideReader);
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
			el.focus();
			el.setSelectionRange(el.value.length, el.value.length);
			el.scrollTop = el.scrollHeight;
		});
	};
	return (
		<section
			className={cn(
				"flex h-full min-h-0 flex-col",
				wide && mode === "notes" && "grid grid-cols-2 divide-x",
			)}
		>
			<div
				className={cn(
					"min-h-0 min-w-0 flex-1 flex-col",
					!wide && mode === "notes" ? "hidden" : "flex",
				)}
			>
				<MobilePdfPreview
					paper={paper}
					paperKey={paperKey}
					connected={connected}
					scope={scope}
					remoteUrl={paperRemoteAssetsFromMetadata(paper).pdfUrl}
					canAgent={canAgent}
					onAsk={onAsk}
					onNote={onNote}
					saving={note.saving}
				/>
			</div>
			{mode === "notes" && <MobileReaderNotes note={note} />}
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
	| { kind: "error"; detail?: string };

const checkingCache: PdfPreviewState = {
	kind: "loading",
	loading: { phase: "cache" },
};

function MobilePdfPreview({
	canAgent,
	paper,
	paperKey,
	connected,
	scope,
	onAsk,
	onNote,
	saving,
	remoteUrl,
}: Pick<ReaderProps, "paper" | "connected" | "scope" | "onAsk" | "canAgent"> & {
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
	const [details, setDetails] = useState(false);
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		const load = async (url: string | null, refreshRemote: boolean) => {
			try {
				setState(checkingCache);
				const candidate = await loadMobilePaperPdf({
					remoteUrl: url,
					scope,
					connected: connectedRef.current,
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
					setState({ kind: "error" });
					return;
				}
				let settled = false;
				const onDocumentLoad = async (result: PdfDocumentLoadResult) => {
					if (signal.aborted || settled) return;
					settled = true;
					if (result.ok) {
						if (candidate.sha256) {
							try {
								localStorage.setItem(
									`mobile-pdf-version:${paperKey}`,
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
					previous = localStorage.getItem(`mobile-pdf-version:${paperKey}`);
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
	}, [attempt, path, remoteUrl, scope, id, paperKey]);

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
				{detail && (
					<p className="mt-1 break-words text-muted-foreground">{detail}</p>
				)}
			</div>
			<Button type="button" variant="outline" className="h-11" onClick={retry}>
				{t("reader.retryPdf")}
			</Button>
		</div>
	);
	const rendering = <MobilePdfSkeleton loading={{ phase: "render" }} />;
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			<button
				type="button"
				aria-expanded={details}
				onClick={() => setDetails(!details)}
				className="flex min-h-10 shrink-0 items-center gap-2 border-b px-3 text-left text-muted-foreground text-xs"
			>
				<Info className="size-4 shrink-0" />
				{state.kind === "ready" && state.candidate.pinnedAt
					? t("readerExtra.pinned", {
							date: new Date(state.candidate.pinnedAt).toLocaleDateString(),
						})
					: t("readerExtra.paperDetails")}
				{state.kind === "ready" && (
					<span className="ml-auto shrink-0">
						{t(
							state.candidate.source === "remote"
								? "readerExtra.publisher"
								: "readerExtra.desktopPdf",
						)}
					</span>
				)}
			</button>
			{state.kind === "ready" && state.versionChanged && (
				<p className="border-b bg-muted p-2 text-xs" role="status">
					{t("readerExtra.olderVersion")}
				</p>
			)}
			{details && (
				<header className="max-h-[40%] shrink-0 select-text space-y-1 overflow-auto border-b px-4 py-3 text-sm">
					<h2 className="font-medium text-base">
						<PaperTitle text={paper.title} />
					</h2>
					<p className="text-muted-foreground">
						{[paper.authors.join(", "), paper.year].filter(Boolean).join(" · ")}
					</p>
					{paper.tags.length > 0 && (
						<p className="truncate text-muted-foreground">
							{paper.tags.map(tagName).join(" · ")}
						</p>
					)}
					{paper.abstract && (
						<p className="text-muted-foreground">{paper.abstract}</p>
					)}
					{state.kind === "ready" && state.candidate.sha256 && (
						<p className="break-all text-muted-foreground text-xs">
							{t("readerExtra.version")} · {state.candidate.sha256}
						</p>
					)}
				</header>
			)}
			<div className="flex min-h-0 flex-1 flex-col">
				{state.kind === "loading" ? (
					<MobilePdfSkeleton loading={state.loading} />
				) : state.kind === "error" ? (
					renderError(state.detail, retryLoad)
				) : (
					<Suspense fallback={rendering}>
						<MobilePdfViewer
							source={null}
							plainViewer
							readingPositionKey={paperKey}
							renderReadingControls={(controls) => (
								<MobileReaderControls
									controls={controls}
									paper={paper}
									saving={saving}
									canAgent={canAgent}
									onAsk={onAsk}
									onNote={onNote}
									source={{
										pdfPath: state.candidate.pdfPath,
										sha256: state.candidate.sha256,
										remoteUrl:
											state.candidate.source === "remote" ? remoteUrl : null,
									}}
								/>
							)}
							sourceBytes={state.candidate.bytes}
							docId={`bridge:${encodeURIComponent(paperKey)}`}
							paperRelPath={path || null}
							className="h-full"
							loadingFallback={rendering}
							onDocumentLoad={state.onDocumentLoad}
							renderLoadError={(error) =>
								error.stage === "engine"
									? renderError(error.message, error.retry)
									: rendering
							}
						/>
					</Suspense>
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
