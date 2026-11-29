import { Check, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobilePdfAskSheet } from "@/components/mobile/mobile-pdf-ask-sheet";
import {
	type MobilePdfSelection,
	MobilePdfViewer,
} from "@/components/mobile/mobile-pdf-viewer";
import { MobileTranslateSheet } from "@/components/mobile/mobile-translate-sheet";
import type {
	MobileAgentHandoff,
	MobileReaderMode,
} from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { bridgeRpc } from "@/lib/bridge/client";
import { loadBridgePaperPdf } from "@/lib/bridge/pdf";
import { notifyError } from "@/lib/core/notify";
import { paperRemoteAssetsFromMetadata } from "@/lib/paper";
import type { PaperMetadata } from "@/lib/paper/types";

export function MobileReaderPage({
	paper,
	mode,
	connected,
	selectedAgentId,
	chromeVisible = true,
	onChromeVisibilityChange,
	onContinueInAgent,
}: {
	paper: PaperMetadata;
	mode: MobileReaderMode;
	connected: boolean;
	selectedAgentId: string | null;
	chromeVisible?: boolean;
	onChromeVisibilityChange?: (visible: boolean) => void;
	onContinueInAgent?: (handoff: MobileAgentHandoff) => void;
}) {
	const { t } = useTranslation("mobile");
	const [notes, setNotes] = useState("");
	const [dirty, setDirty] = useState(false);
	const [saving, setSaving] = useState(false);
	const [justSaved, setJustSaved] = useState(false);
	const [pdfSource, setPdfSource] = useState<string | null>(null);
	const [pdfBytes, setPdfBytes] = useState<ArrayBuffer | null>(null);
	const [pdfError, setPdfError] = useState<string | null>(null);

	// Selection / Paper sheets
	const [translateTarget, setTranslateTarget] =
		useState<MobilePdfSelection | null>(null);
	const [askTarget, setAskTarget] = useState<{
		quote?: string | null;
		pageNumber?: number;
	} | null>(null);

	useEffect(() => {
		setNotes("");
		setDirty(false);
		setJustSaved(false);
		setPdfSource(null);
		setPdfBytes(null);
		setPdfError(null);
		setTranslateTarget(null);
		setAskTarget(null);
		let active = true;

		if (paper.path && connected) {
			void bridgeRpc<string>("vault_read_text", {
				path: `${paper.path}/NOTES.md`,
			})
				.then((content) => {
					if (active) {
						setNotes(content);
						setDirty(false);
					}
				})
				.catch(() => undefined);
		}

		const remotePdf = paperRemoteAssetsFromMetadata(paper).pdfUrl;
		const loadPdf = async () => {
			// Prefer encrypted Bridge transfer for Vault papers (reliable offline cache + no CORS/arXiv flakiness),
			// falling back to remote URL for remote/Discover papers without a local path.
			if (paper.path && connected) {
				try {
					const blob = await loadBridgePaperPdf(paper.path);
					const bytes = await blob.arrayBuffer();
					if (active) {
						setPdfBytes(bytes);
						return;
					}
				} catch {
					// Fall through to remote PDF URL if available.
				}
			}

			if (remotePdf) {
				if (active) {
					setPdfSource(remotePdf);
					return;
				}
			}

			if (active) setPdfError(t("reader.pdfUnavailable"));
		};
		void loadPdf();
		return () => {
			active = false;
		};
	}, [connected, paper, t]);

	const saveNotes = useCallback(
		async (contentToSave = notes) => {
			if (!paper.path) return;
			setSaving(true);
			try {
				await bridgeRpc("vault_write_text", {
					path: `${paper.path}/NOTES.md`,
					content: contentToSave,
				});
				setDirty(false);
				setJustSaved(true);
				window.setTimeout(() => setJustSaved(false), 1800);
			} catch (error) {
				notifyError(
					error instanceof Error ? error.message : t("reader.saveFailed"),
				);
			} finally {
				setSaving(false);
			}
		},
		[notes, paper.path, t],
	);

	const appendToNotes = useCallback(
		(block: string) => {
			setNotes((current) => {
				const sep = current.trim().length > 0 ? "\n\n" : "";
				const next = `${current}${sep}${block}`;
				if (paper.path && connected) {
					void saveNotes(next);
				} else {
					setDirty(true);
				}
				return next;
			});
		},
		[connected, paper.path, saveNotes],
	);

	const handleQuoteToNotes = useCallback(
		(sel: MobilePdfSelection) => {
			const quoteLines = sel.text
				.split("\n")
				.map((line) => `> ${line}`)
				.join("\n");
			appendToNotes(`${quoteLines}\n\n— p. ${sel.pageNumber}`);
		},
		[appendToNotes],
	);

	const handleTranslationToNotes = useCallback(
		(quote: string, translation: string, pageNumber?: number) => {
			const pageSuffix = pageNumber ? ` (p. ${pageNumber})` : "";
			appendToNotes(`> ${quote.trim()}${pageSuffix}\n\n${translation.trim()}`);
		},
		[appendToNotes],
	);

	const pdf = pdfError ? (
		<div className="grid h-full place-items-center p-6 text-center text-muted-foreground text-sm">
			{pdfError}
		</div>
	) : !pdfSource && !pdfBytes ? (
		<div className="grid h-full place-items-center gap-2 text-muted-foreground text-sm">
			<LoaderCircle className="size-5 animate-spin" />
			<span>{t("reader.loadingPdf")}</span>
		</div>
	) : (
		<MobilePdfViewer
			source={pdfSource}
			sourceBytes={pdfBytes}
			docId={`bridge:${paper.id}`}
			chromeVisible={chromeVisible}
			onChromeVisibilityChange={onChromeVisibilityChange}
			onTranslateSelection={(sel) => setTranslateTarget(sel)}
			onAskSelection={(sel) =>
				setAskTarget({ quote: sel.text, pageNumber: sel.pageNumber })
			}
			onAskPaper={(pageNumber) => setAskTarget({ quote: null, pageNumber })}
			onQuoteToNotes={paper.path ? handleQuoteToNotes : undefined}
		/>
	);

	const notesEditor = (
		<div className="relative flex h-full min-h-0 flex-1 flex-col">
			<div className="min-h-0 flex-1 overflow-y-auto pb-20">
				<Textarea
					value={notes}
					placeholder={t("reader.notesPlaceholder")}
					onChange={(event) => {
						setNotes(event.target.value);
						setDirty(true);
					}}
					className="min-h-full w-full resize-none overflow-y-auto rounded-none border-0 p-4 font-mono text-base leading-6 shadow-none field-sizing-fixed focus-visible:ring-0 md:px-6 md:text-base"
				/>
			</div>
			<footer className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between border-t bg-background/90 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md md:px-6">
				<span className="text-muted-foreground text-xs">
					{justSaved
						? t("reader.saved")
						: dirty
							? t("reader.unsaved")
							: paper.path
								? "NOTES.md"
								: ""}
				</span>
				<Button
					size="sm"
					className="pointer-events-auto rounded-xl"
					disabled={saving || !paper.path || !connected}
					onClick={() => void saveNotes()}
				>
					{saving ? (
						<LoaderCircle className="size-3.5 animate-spin" />
					) : justSaved ? (
						<Check className="size-3.5" />
					) : null}
					{saving ? t("reader.saving") : t("reader.save")}
				</Button>
			</footer>
		</div>
	);

	return (
		<section className="flex h-full min-h-0 flex-col">
			<div className="h-full min-h-0 flex-1 md:hidden">
				{mode === "pdf" ? pdf : notesEditor}
			</div>
			<div className="hidden min-h-0 flex-1 md:grid md:grid-cols-2 md:divide-x">
				{pdf}
				{notesEditor}
			</div>

			<MobileTranslateSheet
				open={translateTarget !== null}
				sourceText={translateTarget?.text ?? ""}
				pageNumber={translateTarget?.pageNumber}
				connected={connected}
				onClose={() => setTranslateTarget(null)}
				onSaveToNotes={paper.path ? handleTranslationToNotes : undefined}
			/>

			<MobilePdfAskSheet
				open={askTarget !== null}
				paperTitle={paper.title}
				paperPath={paper.path}
				pageNumber={askTarget?.pageNumber}
				quote={askTarget?.quote}
				selectedAgentId={selectedAgentId}
				connected={connected}
				onClose={() => setAskTarget(null)}
				onContinueInAgent={onContinueInAgent}
			/>
		</section>
	);
}
