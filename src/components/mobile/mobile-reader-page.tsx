import { LoaderCircle } from "lucide-react";
import {
	lazy,
	Suspense,
	useEffect,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
	loadMobilePaperPdf,
	type MobilePdfLoading,
} from "@/components/mobile/mobile-paper-pdf";
import type { MobileReaderMode } from "@/components/mobile/types";
import { PaperTitle } from "@/components/paper/paper-title";
import { Button } from "@/components/ui/button";
import { PageSkeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import type { PdfDocumentLoadResult } from "@/components/viewer/pdf/types";
import { bridgeRpc } from "@/lib/bridge/client";
import { paperRemoteAssetsFromMetadata } from "@/lib/paper";
import { tagName } from "@/lib/paper/tags";
import type { PaperMetadata } from "@/lib/paper/types";

const MobilePdfViewer = lazy(() =>
	import("@/components/viewer/pdf/pdf-viewer").then((module) => ({
		default: module.PdfViewer,
	})),
);

// Match Tailwind's md breakpoint: wide screens show both panes, while narrow
// screens unmount the hidden PDF pane and stop its current download.
const WIDE_READER_QUERY = "(min-width: 48rem)";
function subscribeToReaderWidth(onChange: () => void) {
	const media = window.matchMedia(WIDE_READER_QUERY);
	media.addEventListener("change", onChange);
	return () => media.removeEventListener("change", onChange);
}
function isWideReader() {
	return window.matchMedia(WIDE_READER_QUERY).matches;
}

export function MobileReaderPage({
	paper,
	mode,
}: {
	paper: PaperMetadata;
	mode: MobileReaderMode;
}) {
	const { t } = useTranslation("mobile");
	const [notes, setNotes] = useState("");
	const [saving, setSaving] = useState(false);
	const wide = useSyncExternalStore(subscribeToReaderWidth, isWideReader);
	const paperPath = paper.path;
	const remoteUrl = paperRemoteAssetsFromMetadata(paper).pdfUrl;

	useEffect(() => {
		if (!paperPath) return;
		let active = true;
		void bridgeRpc<string>("vault_read_text", {
			path: `${paperPath}/NOTES.md`,
		})
			.then((content) => active && setNotes(content))
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, [paperPath]);

	const save = async () => {
		if (!paperPath) return;
		setSaving(true);
		try {
			await bridgeRpc("vault_write_text", {
				path: `${paperPath}/NOTES.md`,
				content: notes,
			});
		} finally {
			setSaving(false);
		}
	};
	return (
		<section className="flex h-full min-h-0 flex-col md:grid md:grid-cols-2 md:divide-x">
			{(wide || mode === "pdf") && (
				<MobilePdfPreview
					key={paperPath || paper.id}
					paper={paper}
					remoteUrl={remoteUrl}
				/>
			)}
			{(wide || mode === "notes") && (
				<div className="relative flex h-full min-h-0 flex-1 flex-col">
					<div className="min-h-0 flex-1 overflow-y-auto pb-20">
						<Textarea
							value={notes}
							onChange={(event) => setNotes(event.target.value)}
							className="min-h-full w-full resize-none overflow-y-auto rounded-none border-0 p-4 font-mono text-base leading-6 shadow-none field-sizing-fixed focus-visible:ring-0 md:px-6 md:text-base"
						/>
					</div>
					<footer className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-end border-t bg-background/95 px-4 py-3 backdrop-blur md:px-6">
						<Button
							size="sm"
							className="pointer-events-auto"
							disabled={saving}
							onClick={() => void save()}
						>
							{saving ? (
								<LoaderCircle className="size-3.5 animate-spin" />
							) : null}
							{saving ? t("reader.saving") : t("reader.save")}
						</Button>
					</footer>
				</div>
			)}
		</section>
	);
}

type PdfPreviewState =
	| { kind: "loading"; loading: MobilePdfLoading }
	| {
			kind: "ready";
			bytes: ArrayBuffer;
			onDocumentLoad: (result: PdfDocumentLoadResult) => void;
	  }
	| { kind: "error"; detail?: string };

const checkingCache: PdfPreviewState = {
	kind: "loading",
	loading: { phase: "cache" },
};

function MobilePdfPreview({
	paper,
	remoteUrl,
}: {
	paper: PaperMetadata;
	remoteUrl: string | null;
}) {
	const { t } = useTranslation("mobile");
	const [state, setState] = useState<PdfPreviewState>(checkingCache);
	const [attempt, setAttempt] = useState(0);
	const path = paper.path;
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		const load = async (url: string | null, refreshRemote: boolean) => {
			try {
				setState(checkingCache);
				const candidate = await loadMobilePaperPdf({
					remoteUrl: url,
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
						await candidate.cacheAfterOpen?.();
						return;
					}
					await candidate.discardCached?.();
					if (signal.aborted) return;
					if (candidate.source === "remote" && path) {
						// A parser rejection gets one Bridge-only attempt, never
						// another GET. A failed Bridge open is terminal for this run.
						void load(null, false);
					} else {
						setState({ kind: "error", detail: result.message });
					}
				};
				setState({
					kind: "ready",
					bytes: candidate.bytes,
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
	}, [attempt, path, remoteUrl]);

	const retryLoad = () => {
		setState(checkingCache);
		setAttempt((current) => current + 1);
	};
	const renderError = (detail: string | undefined, retry: () => void) => (
		<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm">
			<div role="alert">
				<p className="font-medium">{t("reader.pdfUnavailable")}</p>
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
			<header className="shrink-0 space-y-1 border-b px-8 py-3 text-sm">
				<h2 className="line-clamp-2 font-medium text-base">
					<PaperTitle text={paper.title} />
				</h2>
				<p className="line-clamp-2 text-muted-foreground">
					{[paper.authors.join(", "), paper.year].filter(Boolean).join(" · ")}
				</p>
				{paper.tags.length > 0 && (
					<p className="truncate text-muted-foreground">
						{paper.tags.map(tagName).join(" · ")}
					</p>
				)}
				{paper.abstract && (
					<p className="line-clamp-2 text-muted-foreground">{paper.abstract}</p>
				)}
			</header>
			<div className="flex min-h-0 flex-1 flex-col">
				{state.kind === "loading" ? (
					<MobilePdfSkeleton loading={state.loading} />
				) : state.kind === "error" ? (
					renderError(state.detail, retryLoad)
				) : (
					<Suspense fallback={rendering}>
						<MobilePdfViewer
							source={null}
							sourceBytes={state.bytes}
							docId={`bridge:${paper.id}`}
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
