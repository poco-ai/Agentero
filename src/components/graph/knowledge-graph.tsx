import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { GraphView } from "@/components/graph";
import { CreatePropertyDialog } from "@/components/library/custom-property-dialogs";
import { commands, type JobKind } from "@/generated/bindings";
import {
	useCustomProperties,
	useLibraryStore,
	useVaultStore,
	useWikiStore,
} from "@/hooks/use-app-stores";
import { errorText } from "@/lib/core/error";
import { matchesVault } from "@/lib/core/path";
import type {
	GraphGhostNode,
	GraphNoteNode,
	GraphPaperNode,
	GraphPaperNoteNode,
	GraphPartitionMode,
	GraphScope,
	VaultGraphSnapshot,
} from "@/lib/graph";
import { importGraphPaper } from "@/lib/graph/import-paper";
import { lifecycle } from "@/lib/lifecycle";
import { scanCitingPapers } from "@/lib/paper/library-actions";
import type { PaperMetadata } from "@/lib/paper/types";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { joinVaultPath } from "@/lib/vault/path";
import { getVaultPath, vaultLoadGeneration } from "@/lib/vault/store";
import { openPaper, openPaperNotes, openPath } from "@/lib/workspace/actions";

const GRAPH_REFRESH_DEBOUNCE_MS = 280;

const GRAPH_RELEVANT_JOB_KINDS: ReadonlySet<JobKind> = new Set<JobKind>([
	"parseRefs",
	"recognizeMetadata",
	"import",
	"downloadAssets",
	"libraryIo",
	"metadataRefresh",
	"citingScan",
]);

function ghostImportIdentifier(node: GraphGhostNode): string {
	const direct = node.identifier?.trim();
	if (direct) return direct;
	const doi = node.doi?.trim();
	if (doi) return doi;
	const arxiv = node.arxivId?.trim();
	if (arxiv) return arxiv.startsWith("arXiv:") ? arxiv : `arXiv:${arxiv}`;
	return node.title.trim();
}

export function KnowledgeGraph({
	visible: panelVisible,
	compact,
	onExpand,
	onFocusChange,
	activeNodeId,
	selection,
	onSelection,
	paths,
	parentDir,
	scope,
	onScopeChange,
	lineageOrder,
}: {
	visible: boolean;
	compact?: boolean;
	onExpand?: () => void;
	onFocusChange?: (id: string | null) => void;
	activeNodeId: string | null;
	selection?: string | null;
	onSelection: (id: string | null) => void;
	paths?: Set<string>;
	parentDir?: string;
	scope?: GraphScope;
	onScopeChange?: (scope: GraphScope) => void;
	lineageOrder?: "asc" | "desc";
}) {
	const { t } = useTranslation("app");
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const wikiIndexRevision = useWikiStore((s) => s.wikiIndexRevision);
	const libraryPapers = useLibraryStore((s) => s.papers);
	const ioBusy = useLibraryStore((s) => s.ioBusy);
	const customProperties = useCustomProperties();
	const [snapshot, setSnapshot] = useState<VaultGraphSnapshot | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [importingGhostId, setImportingGhostId] = useState<string | null>(null);
	const [createPropertyOpen, setCreatePropertyOpen] = useState(false);
	const [partitionMode, setPartitionMode] = useState<GraphPartitionMode>({
		kind: "none",
	});

	const panelVisibleRef = useRef(panelVisible);
	panelVisibleRef.current = panelVisible;

	const mountedRef = useRef(true);
	const requestIdRef = useRef(0);
	const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const staleWhileHiddenRef = useRef(false);
	const importingGhostIdRef = useRef<string | null>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (refreshTimerRef.current) {
				clearTimeout(refreshTimerRef.current);
				refreshTimerRef.current = null;
			}
		};
	}, []);

	const fetchSnapshot = useCallback(
		async (targetVault: string | null, opts?: { notifyOnError?: boolean }) => {
			const requestId = ++requestIdRef.current;
			if (!targetVault) {
				setSnapshot(null);
				setError(null);
				setLoading(false);
				return;
			}
			const generation = vaultLoadGeneration();
			const isCurrent = () =>
				mountedRef.current &&
				requestIdRef.current === requestId &&
				getVaultPath() === targetVault &&
				vaultLoadGeneration() === generation;

			setLoading(true);
			try {
				const data = await callCommand(
					() => commands.vaultGraphSnapshot({ vaultPath: targetVault }),
					{ fallback: t("sidebarGraph.loadFailed") },
				);
				if (!isCurrent()) return;
				setSnapshot(data);
				setError(null);
				staleWhileHiddenRef.current = false;
			} catch (err) {
				if (!isCurrent()) return;
				const message = errorText(err);
				setError(message);
				if (opts?.notifyOnError) {
					notifyError(t("sidebarGraph.loadFailed"), { description: message });
				}
			} finally {
				if (isCurrent()) {
					setLoading(false);
				}
			}
		},
		[t],
	);

	const scheduleRefresh = useCallback(
		(targetVault: string | null) => {
			if (!targetVault) return;
			if (!panelVisibleRef.current) {
				staleWhileHiddenRef.current = true;
				return;
			}
			if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
			refreshTimerRef.current = setTimeout(() => {
				refreshTimerRef.current = null;
				void fetchSnapshot(targetVault);
			}, GRAPH_REFRESH_DEBOUNCE_MS);
		},
		[fetchSnapshot],
	);

	// Initial load & vault switches: reset state immediately so a previous
	// vault's graph never flashes while the new vault loads.
	const prevVaultRef = useRef<string | null>(null);
	useEffect(() => {
		if (refreshTimerRef.current) {
			clearTimeout(refreshTimerRef.current);
			refreshTimerRef.current = null;
		}
		if (prevVaultRef.current !== vaultPath) {
			prevVaultRef.current = vaultPath;
			setSnapshot(null);
			setError(null);
			staleWhileHiddenRef.current = false;
		}
		if (!vaultPath) {
			setLoading(false);
			return;
		}
		if (!panelVisibleRef.current) {
			staleWhileHiddenRef.current = true;
			return;
		}
		void fetchSnapshot(vaultPath);
	}, [vaultPath, fetchSnapshot]);

	// Flush any deferred refresh when the Graph tab or right rail becomes visible.
	useEffect(() => {
		if (!panelVisible || !vaultPath) return;
		if (staleWhileHiddenRef.current || (!snapshot && !loading && !error)) {
			staleWhileHiddenRef.current = false;
			void fetchSnapshot(vaultPath);
		}
	}, [panelVisible, vaultPath, snapshot, loading, error, fetchSnapshot]);

	// Reactive debounced refresh when wiki links or library catalog change.
	const initialSignalsRef = useRef({
		vault: vaultPath,
		wikiRevision: wikiIndexRevision,
		papers: libraryPapers,
	});
	useEffect(() => {
		const prev = initialSignalsRef.current;
		if (
			prev.vault === vaultPath &&
			prev.wikiRevision === wikiIndexRevision &&
			prev.papers === libraryPapers
		) {
			return;
		}
		initialSignalsRef.current = {
			vault: vaultPath,
			wikiRevision: wikiIndexRevision,
			papers: libraryPapers,
		};
		scheduleRefresh(vaultPath);
	}, [vaultPath, wikiIndexRevision, libraryPapers, scheduleRefresh]);

	// Reactive debounced refresh on paper/citation lifecycle events.
	useEffect(() => {
		if (!vaultPath) return;
		const trigger = () => scheduleRefresh(vaultPath);
		const unsubs = [
			lifecycle.on("paper:imported", ({ vaultId }) => {
				if (matchesVault(vaultPath, vaultId)) trigger();
			}),
			lifecycle.on("paper:assets-ready", ({ vaultId }) => {
				if (matchesVault(vaultPath, vaultId)) trigger();
			}),
			lifecycle.on("paper:renamed", ({ vaultId }) => {
				if (matchesVault(vaultPath, vaultId)) trigger();
			}),
			lifecycle.on("job:completed", (payload) => {
				if (
					GRAPH_RELEVANT_JOB_KINDS.has(payload.kind) &&
					matchesVault(vaultPath, payload.vaultId)
				) {
					trigger();
				}
			}),
		];
		return () => {
			for (const off of unsubs) off();
		};
	}, [vaultPath, scheduleRefresh]);

	const scoped = useMemo(() => {
		if (!paths || !snapshot) return snapshot;
		const allowed = new Set(
			snapshot.nodes
				.filter((n) =>
					n.kind === "paper"
						? paths.has(n.path)
						: n.kind === "paper_note"
							? paths.has(n.parentPaperId)
							: false,
				)
				.map((n) => n.id),
		);
		// Include directly linked notes and unimported references, never unrelated papers.
		const members = new Set(allowed);
		for (const edge of snapshot.edges) {
			if (members.has(edge.source)) allowed.add(edge.target);
			if (members.has(edge.target)) allowed.add(edge.source);
		}
		const nodes = snapshot.nodes.filter(
			(n) =>
				allowed.has(n.id) &&
				(members.has(n.id) || n.kind === "note" || n.kind === "ghost"),
		);
		const ids = new Set(nodes.map((n) => n.id));
		return {
			...snapshot,
			nodes,
			edges: snapshot.edges.filter(
				(e) => ids.has(e.source) && ids.has(e.target),
			),
		};
	}, [snapshot, paths]);
	const handleOpenNote = useCallback(
		(node: GraphNoteNode) => {
			if (!vaultPath) return;
			openPath(joinVaultPath(vaultPath, node.path));
		},
		[vaultPath],
	);

	const handleOpenPaperPdf = useCallback(
		(node: GraphPaperNode) => {
			if (!vaultPath) return;
			openPaper(joinVaultPath(vaultPath, node.path));
		},
		[vaultPath],
	);

	const handleOpenPaperNote = useCallback(
		(node: GraphPaperNode | GraphPaperNoteNode) => {
			if (!vaultPath) return;
			if (node.kind === "paper_note") {
				openPath(joinVaultPath(vaultPath, node.path));
				return;
			}
			openPaperNotes(joinVaultPath(vaultPath, node.path));
		},
		[vaultPath],
	);

	const handleImportGhostPaper = useCallback(
		(node: GraphGhostNode) => {
			const targetVault = getVaultPath();
			if (!targetVault) return;
			if (importingGhostIdRef.current) return;
			const identifier = ghostImportIdentifier(node);
			if (!identifier) {
				notifyError(t("sidebarGraph.importMissingId"));
				return;
			}
			importingGhostIdRef.current = node.id;
			setImportingGhostId(node.id);
			void (async () => {
				try {
					await importGraphPaper(targetVault, identifier, parentDir);
				} catch (err) {
					notifyError(t("sidebarGraph.importFailed"), {
						description: errorText(err),
					});
				} finally {
					importingGhostIdRef.current = null;
					if (mountedRef.current) {
						setImportingGhostId(null);
					}
					if (getVaultPath() === targetVault) {
						scheduleRefresh(targetVault);
					}
				}
			})();
		},
		[parentDir, scheduleRefresh, t],
	);

	const papersByPath = useMemo(() => {
		const map = new Map<string, PaperMetadata>();
		for (const paper of libraryPapers) {
			map.set(paper.path, paper);
		}
		return map;
	}, [libraryPapers]);

	const handleRefresh = useCallback(() => {
		if (!vaultPath) return;
		void fetchSnapshot(vaultPath, { notifyOnError: true });
	}, [vaultPath, fetchSnapshot]);

	return (
		<>
			<GraphView
				compact={compact}
				vaultPath={vaultPath}
				onExpand={onExpand}
				onFocusChange={onFocusChange}
				snapshot={scoped}
				papersByPath={papersByPath}
				customProperties={customProperties}
				onAddProperty={
					vaultPath ? () => setCreatePropertyOpen(true) : undefined
				}
				partitionMode={partitionMode}
				onPartitionModeChange={setPartitionMode}
				initialSelection={selection}
				onSelection={onSelection}
				loading={loading}
				hasVault={Boolean(vaultPath)}
				error={error}
				activeNodeId={activeNodeId}
				importingGhostId={importingGhostId}
				visible={panelVisible}
				onOpenPaperPdf={handleOpenPaperPdf}
				onOpenPaperNote={handleOpenPaperNote}
				onOpenNote={handleOpenNote}
				onImportGhostPaper={handleImportGhostPaper}
				citingScanBusy={ioBusy === "citing"}
				onScanCiting={vaultPath ? () => void scanCitingPapers() : undefined}
				onRefresh={handleRefresh}
				scope={scope}
				onScopeChange={onScopeChange}
				lineageOrder={lineageOrder}
			/>
			{vaultPath ? (
				<CreatePropertyDialog
					open={createPropertyOpen}
					onOpenChange={setCreatePropertyOpen}
					vaultPath={vaultPath}
					onCreated={(prop) => {
						if (prop.type !== "text") {
							setPartitionMode({ kind: "property", propertyId: prop.id });
						}
					}}
				/>
			) : null}
		</>
	);
}
