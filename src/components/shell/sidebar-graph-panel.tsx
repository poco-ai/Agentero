import type { IDockviewPanelProps } from "dockview-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { GraphView } from "@/components/graph";
import {
	useLibraryStore,
	useUiStore,
	useVaultStore,
	useWikiStore,
	useWorkspaceStore,
} from "@/hooks/use-app-stores";
import { commands, type JobKind } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApiResult } from "@/lib/core/ipc";
import { notifyError } from "@/lib/core/notify";
import type {
	GraphGhostNode,
	GraphNoteNode,
	GraphPaperNode,
	GraphPaperNoteNode,
	VaultGraphSnapshot,
} from "@/lib/graph";
import { lifecycle } from "@/lib/lifecycle";
import { lookupSubmit } from "@/lib/paper/import-actions";
import { refreshLibrary } from "@/lib/paper/library-store";
import type { SidebarPanelParams } from "@/lib/shell/sidebar-tabs";
import { joinVaultPath } from "@/lib/vault/path";
import { getVaultPath, vaultLoadGeneration } from "@/lib/vault/store";
import { openPaper, openPaperNotes, openPath } from "@/lib/workspace/actions";
import { sidebarVaultRelative } from "@/lib/workspace/sidebar-files";
import type { DocTab } from "@/lib/workspace/tabs/types";

const GRAPH_REFRESH_DEBOUNCE_MS = 280;

const GRAPH_RELEVANT_JOB_KINDS: ReadonlySet<JobKind> = new Set<JobKind>([
	"parseRefs",
	"wikiReindex",
	"recognizeMetadata",
	"import",
	"downloadAssets",
	"libraryIo",
	"metadataRefresh",
]);

function resolveActiveTabNodeId(
	vaultPath: string | null,
	activeTab: DocTab | null,
): string | null {
	if (!vaultPath || !activeTab) return null;
	if (activeTab.kind !== "paper" && activeTab.kind !== "file") return null;
	return sidebarVaultRelative(vaultPath, activeTab.path);
}

function ghostImportIdentifier(node: GraphGhostNode): string {
	const direct = node.identifier?.trim();
	if (direct) return direct;
	const doi = node.doi?.trim();
	if (doi) return doi;
	const arxiv = node.arxivId?.trim();
	if (arxiv) return arxiv.startsWith("arXiv:") ? arxiv : `arXiv:${arxiv}`;
	return node.title.trim();
}

export function SidebarGraphPanel({
	api,
}: IDockviewPanelProps<SidebarPanelParams>) {
	const { t } = useTranslation("app");
	const vaultPath = useVaultStore((s) => s.vaultPath);
	const wikiIndexRevision = useWikiStore((s) => s.wikiIndexRevision);
	const libraryPapers = useLibraryStore((s) => s.papers);
	const railOpen = useUiStore(
		(s) => s.rightSidebarOpen || s.rightRailSlidingOut,
	);
	const activeTab = useWorkspaceStore(
		(s) => s.tabs.find((tab) => tab.id === s.activeTabId) ?? null,
	);

	const [visible, setVisible] = useState(api.isVisible);
	const [snapshot, setSnapshot] = useState<VaultGraphSnapshot | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [importingGhostId, setImportingGhostId] = useState<string | null>(null);

	const panelVisible = visible && railOpen;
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

	useEffect(() => {
		const subscription = api.onDidVisibilityChange(({ isVisible }) =>
			setVisible(isVisible),
		);
		return () => subscription.dispose();
	}, [api]);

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
				const data = await callApiResult(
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
			lifecycle.on("paper:imported", trigger),
			lifecycle.on("paper:assets-ready", trigger),
			lifecycle.on("paper:renamed", trigger),
			lifecycle.on("job:completed", (payload) => {
				if (GRAPH_RELEVANT_JOB_KINDS.has(payload.kind)) {
					trigger();
				}
			}),
		];
		return () => {
			for (const off of unsubs) off();
		};
	}, [vaultPath, scheduleRefresh]);

	const activeNodeId = useMemo(
		() => resolveActiveTabNodeId(vaultPath, activeTab),
		[vaultPath, activeTab],
	);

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
					await lookupSubmit([identifier], {
						onComplete: async () => {
							await refreshLibrary();
							if (getVaultPath() === targetVault) {
								await fetchSnapshot(targetVault);
							}
						},
					});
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
		[fetchSnapshot, scheduleRefresh, t],
	);

	const handleRefresh = useCallback(() => {
		if (!vaultPath) return;
		void fetchSnapshot(vaultPath, { notifyOnError: true });
	}, [vaultPath, fetchSnapshot]);

	return (
		<div
			data-sidebar-view={api.id}
			className="h-full min-h-0 min-w-0 overflow-hidden bg-sidebar"
		>
			<GraphView
				snapshot={snapshot}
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
				onRefresh={handleRefresh}
			/>
		</div>
	);
}
