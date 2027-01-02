import { useEffect, useMemo, useState } from "react";
import {
	AnnotationsPanel,
	type AskRow,
	type VisualTraceRow,
} from "@/components/viewer/panels/annotations-panel";
import { toVaultRelative } from "@/lib/core/path";
import { isLibraryVirtualPath, isTrashVirtualPath } from "@/lib/paper/api";
import { readPdfVisualTraces } from "@/lib/pdf/agent-trace/io";
import { tracePreview } from "@/lib/pdf/agent-trace/schema";
import {
	loadPdfVisualTraceThumbnails,
	type PdfVisualTraceThumbnail,
} from "@/lib/pdf/agent-trace/thumbnail";
import type { PdfVisualSessionTrace } from "@/lib/pdf/agent-trace/types";
import {
	annotationWikilinkAlias,
	listPaperAnnotationSummaries,
	type PaperAnnotationSummary,
} from "@/lib/pdf/annotation-ref";
import { listPdfAskThreads } from "@/lib/pdf/ask/io";
import { joinVaultPath } from "@/lib/vault";
import { paperDirFromPath } from "@/lib/vault/paper-folders";
import { wikiTargetForPaper } from "@/lib/wiki/annotation-link";

export function FeatureAnnotations({
	selectedPath,
	vaultPath,
	vaultPaperPaths,
	refreshRevision,
}: {
	selectedPath: string | null;
	vaultPath: string | null;
	vaultPaperPaths: string[];
	refreshRevision: number;
}) {
	const paperAbs = useMemo(() => {
		if (!selectedPath || !vaultPath) return null;
		if (
			isLibraryVirtualPath(selectedPath) ||
			isTrashVirtualPath(selectedPath)
		) {
			return null;
		}
		const relative = toVaultRelative(vaultPath, selectedPath);
		const paperDir = paperDirFromPath(relative, vaultPaperPaths);
		if (!paperDir) return null;
		return joinVaultPath(vaultPath, paperDir);
	}, [selectedPath, vaultPath, vaultPaperPaths]);

	const [diskSummaries, setDiskSummaries] = useState<PaperAnnotationSummary[]>(
		[],
	);
	const [diskAsks, setDiskAsks] = useState<AskRow[]>([]);
	const [diskVisuals, setDiskVisuals] = useState<PdfVisualSessionTrace[]>([]);
	const [visualThumbs, setVisualThumbs] = useState<
		Record<string, PdfVisualTraceThumbnail>
	>({});

	useEffect(() => {
		void refreshRevision;
		if (!paperAbs) {
			setDiskSummaries([]);
			setDiskAsks([]);
			setDiskVisuals([]);
			return;
		}
		let cancelled = false;
		void (async () => {
			const [summaries, asks, visuals] = await Promise.all([
				listPaperAnnotationSummaries(paperAbs),
				listPdfAskThreads(paperAbs),
				readPdfVisualTraces(paperAbs),
			]);
			if (cancelled) return;
			setDiskSummaries(summaries);
			setDiskVisuals(visuals);
			setDiskAsks(
				asks
					.filter((th) => th.messages.some((m) => m.role === "user"))
					.map((th) => {
						const firstUser = th.messages.find((m) => m.role === "user");
						return {
							id: th.id,
							page: th.anchor.page,
							preview:
								firstUser?.content.trim() || th.anchor.quote?.trim() || th.id,
							messageCount: th.messages.filter(
								(m) => m.role === "user" || m.role === "assistant",
							).length,
						};
					}),
			);
		})();
		return () => {
			cancelled = true;
		};
	}, [paperAbs, refreshRevision]);

	useEffect(() => {
		let cancelled = false;
		void loadPdfVisualTraceThumbnails(paperAbs, diskVisuals).then((images) => {
			if (!cancelled) setVisualThumbs(images);
		});
		return () => {
			cancelled = true;
		};
	}, [paperAbs, diskVisuals]);

	const visualTraceRows = useMemo<VisualTraceRow[]>(
		() =>
			diskVisuals.length
				? [...diskVisuals]
						.sort(
							(a, b) =>
								a.page - b.page || (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0),
						)
						.map((tr) => ({
							id: tr.id,
							page: tr.page,
							preview: tracePreview(tr, "Visual annotation", 160),
							linkAlias: annotationWikilinkAlias(null, tr.comment),
							thumbnail: visualThumbs[tr.id] ?? null,
						}))
				: diskSummaries
						.filter((s) => s.kind === "visual" || s.kind === "agent-trace")
						.map((s) => ({
							id: s.id,
							page: s.page,
							preview: s.preview,
							linkAlias: annotationWikilinkAlias(null, s.preview),
						})),
		[diskVisuals, diskSummaries, visualThumbs],
	);

	const wikiTarget = useMemo(() => {
		if (!paperAbs || !vaultPath) return null;
		const rel = toVaultRelative(vaultPath, paperAbs);
		return rel ? wikiTargetForPaper(rel, rel) : null;
	}, [paperAbs, vaultPath]);

	// Jump actions need the main-window PDF handle — list-only in the popout.
	return (
		<AnnotationsPanel
			asks={diskAsks}
			visualTraces={visualTraceRows}
			wikiTarget={wikiTarget}
			onJumpAsk={() => {}}
			onDeleteAsk={() => {}}
			onJumpVisual={() => {}}
			onDeleteVisual={() => {}}
		/>
	);
}
