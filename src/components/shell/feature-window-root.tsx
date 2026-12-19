import { Pin, PinOff } from "lucide-react";
import {
	lazy,
	Suspense,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { clearPopoutVaultStores } from "@/app/bootstrap/lifecycle";
import { registerPdfTurnFinalizers } from "@/app/bootstrap/pdf-turn-finalizers";
import {
	noteExternalLibraryPaths,
	noteTreePaths,
	noteWikiPath,
} from "@/app/bootstrap/refresh-wave";
import { TrafficLightSpacer } from "@/components/shell/traffic-light-spacer";
import { WindowControls } from "@/components/shell/window-controls";
import { WindowHeader } from "@/components/shell/window-header";
import {
	AnnotationsPanel,
	type AskRow,
	type VisualTraceRow,
} from "@/components/viewer";
import {
	useLibraryStore,
	useSettings,
	useVaultStore,
} from "@/hooks/use-app-stores";
import { useExternalFileDrop } from "@/hooks/use-external-file-drop";
import { useInteractiveTasks } from "@/hooks/use-interactive-tasks";
import { useNativeSelectAllGuard } from "@/hooks/use-native-select-all-guard";
import { useSaveOnWindowClose } from "@/hooks/use-save-on-window-close";
import { useVaultFileEvents } from "@/hooks/use-vault-file-events";
import {
	useWindowVaultHold,
	vaultPathsMatch,
	type WindowVaultHold,
} from "@/hooks/use-window-vault-hold";
import { getAgentSessionState } from "@/lib/agent/agent-session-store";
import { focusAgentComposer } from "@/lib/agent/composer-focus";
import { pinSelection } from "@/lib/agent/selection-store";
import { queueVisualDraftForRecipient } from "@/lib/agent/visual-context-store";
import { toVaultRelative } from "@/lib/core/path";
import { initLifecycleBridge } from "@/lib/lifecycle";
import { isLibraryVirtualPath, isTrashVirtualPath } from "@/lib/paper/api";
import { paperDirFromPath } from "@/lib/paper/detect";
import { refreshLibrary } from "@/lib/paper/library-store";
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
	wikiTargetForPaper,
} from "@/lib/pdf/annotation-ref";
import { listPdfAskThreads } from "@/lib/pdf/ask/io";
import { isMacOS, isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import { closeCurrentWindow } from "@/lib/shell/close-window";
import {
	type FeatureViewType,
	readFeatureWindowView,
	setCurrentWindowAlwaysOnTop,
} from "@/lib/shell/feature-window";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { resolveShortcutId } from "@/lib/shell/shortcuts";
import { setAgentPanelMounted } from "@/lib/shell/ui-store";
import { listenWindowEvent, WINDOW_EVENTS } from "@/lib/shell/window-events";
import {
	listenWorkspaceActive,
	type WorkspaceActiveChangedPayload,
} from "@/lib/shell/workspace-broadcast";
import { joinVaultPath } from "@/lib/vault";
import { attachWindowToVault } from "@/lib/vault/actions";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { getVaultPath, refreshTree } from "@/lib/vault/store";
import {
	rebuildWikiAndNotify,
	shouldIgnoreInternalRenameEvent,
} from "@/lib/wiki/store";
import { openCitation } from "@/lib/workspace/actions";

const AgentPanel = lazy(() =>
	import("@/components/agent/agent-panel").then((m) => ({
		default: m.AgentPanel,
	})),
);

function readFeatureQuery(): {
	vaultPath: string | null;
	activePath: string | null;
	paperTitle: string | null;
} {
	try {
		const params = new URLSearchParams(window.location.search);
		return {
			vaultPath: params.get("vault_path"),
			activePath: params.get("active_path"),
			paperTitle: params.get("paper_title"),
		};
	} catch {
		return { vaultPath: null, activePath: null, paperTitle: null };
	}
}

function viewTitleKey(
	view: FeatureViewType,
): "labels.agent" | "titlebar.annotationsPanel" {
	switch (view) {
		case "agent":
			return "labels.agent";
		case "annotations":
			return "titlebar.annotationsPanel";
		default:
			return "labels.agent";
	}
}

function handleAgentOpenSource(source: string): void {
	openCitation(source);
}

/**
 * Open `vault` in this feature window and hold it. `refreshIfUnopened` keeps
 * the initial boot's refresh even when the directory is missing.
 */
async function openFeatureVault(
	vault: string,
	hold: WindowVaultHold,
	ticket: number,
	refreshIfUnopened: boolean,
): Promise<void> {
	const alreadyOpen = vaultPathsMatch(getVaultPath(), vault);
	if (!alreadyOpen && getVaultPath()) {
		clearPopoutVaultStores();
	}
	await attachWindowToVault(vault);
	if (ticket !== hold.current()) return;
	const opened = vaultPathsMatch(getVaultPath(), vault);
	if (opened) await hold.adopt(vault, ticket);
	if (ticket !== hold.current()) return;
	if (!opened && !refreshIfUnopened) return;
	await refreshTree(vault);
	// A real attach already rebuilt the Wiki in attachWindowToVault.
	if ((alreadyOpen || !opened) && !isRemoteVaultHandle(vault)) {
		await rebuildWikiAndNotify(vault);
	}
	await refreshLibrary();
}

function FeatureAnnotations({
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

export function FeatureWindowRoot() {
	useInteractiveTasks();
	useEffect(registerPdfTurnFinalizers, []);
	useSaveOnWindowClose();
	useExternalFileDrop({ allowImport: false });

	const { t } = useTranslation(["app"]);
	const view = useMemo(() => readFeatureWindowView() ?? "agent", []);
	const bootQuery = useMemo(() => readFeatureQuery(), []);
	const isMac = useMemo(() => isMacOS(), []);
	const [ready, setReady] = useState(false);
	const [annotationsRevision, setAnnotationsRevision] = useState(0);
	useNativeSelectAllGuard();
	const [followed, setFollowed] = useState<WorkspaceActiveChangedPayload>({
		path: bootQuery.activePath,
		vaultPath: bootQuery.vaultPath,
		paperTitle: bootQuery.paperTitle,
	});
	const vaultHold = useWindowVaultHold();

	const vaultPath = useVaultStore((s) => s.vaultPath);
	const vaultFilePaths = useVaultStore((s) => s.vaultFilePaths);
	const vaultDirPaths = useVaultStore((s) => s.vaultDirPaths);
	const vaultPaperPaths = useVaultStore((s) => s.vaultPaperPaths);
	const paperMetaByRelPath = useLibraryStore((s) => s.paperMetaByRelPath);
	const paperTreeLabelMode = useSettings((s) => s.paperTreeLabelMode);

	const onDiskChange = useCallback(
		(_absPath: string) => {
			if (view === "annotations") {
				setAnnotationsRevision((n) => n + 1);
			}
		},
		[view],
	);

	const onStructuralChange = useCallback(
		(changedAbsPaths: string[]) => {
			noteTreePaths(changedAbsPaths);
			if (view === "annotations") {
				setAnnotationsRevision((n) => n + 1);
			}
		},
		[view],
	);

	const onLibraryChange = useCallback((paths: string[]) => {
		noteExternalLibraryPaths(paths);
	}, []);

	const onWikiChange = useCallback((absPath: string) => {
		noteWikiPath(absPath);
	}, []);

	// Per-window watcher so popped-out AgentPanel and FeatureAnnotations
	// observe external file edits and structural changes on disk.
	useVaultFileEvents({
		vaultPath,
		onDiskChange,
		onStructuralChange,
		onLibraryChange,
		onWikiChange,
		shouldIgnoreEvent: shouldIgnoreInternalRenameEvent,
	});

	useEffect(() => {
		if (!isTauri()) return;
		return initLifecycleBridge();
	}, []);

	useEffect(() => {
		setAgentPanelMounted(true);
		const ticket = vaultHold.claim();
		let cancelled = false;
		const vault = bootQuery.vaultPath;
		const opening = vault
			? vaultHold.enqueue(ticket, () =>
					openFeatureVault(vault, vaultHold, ticket, true),
				)
			: Promise.resolve();
		void opening.finally(() => {
			if (!cancelled) setReady(true);
		});
		return () => {
			cancelled = true;
			vaultHold.invalidate(ticket);
		};
	}, [bootQuery.vaultPath, vaultHold]);

	useEffect(
		() =>
			toSafeDisposer(
				listenWorkspaceActive((payload) => {
					setFollowed(payload);
					const next = payload.vaultPath?.trim() ?? "";
					if (!next || vaultPathsMatch(getVaultPath(), next)) return;
					const ticket = vaultHold.claim();
					void vaultHold.enqueue(ticket, () =>
						openFeatureVault(next, vaultHold, ticket, false),
					);
				}),
			),
		[vaultHold],
	);

	useEffect(() => {
		if (view !== "agent") return;
		return listenWindowEvent(
			WINDOW_EVENTS.agentFeatureComposerInput,
			(payload) => {
				const sessionId = getAgentSessionState().activeTabId;
				const recipient = { scopeId: null, sessionId };
				for (const selection of payload.selections)
					pinSelection(selection, recipient);
				for (const draft of payload.visualDrafts ?? [])
					queueVisualDraftForRecipient(draft, recipient);
				focusAgentComposer({ scopeId: null, preserveCaret: true });
			},
		);
	}, [view]);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				document.querySelector("[data-shortcut-recording]")
			)
				return;
			const id = resolveShortcutId(event, { settingsOpen: true });
			if (id === "closeSheet" || id === "closeTab") {
				event.preventDefault();
				closeCurrentWindow();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, []);

	const selectedPath = followed.path;
	const selectedPaperTitle = followed.paperTitle ?? null;
	const title = t(viewTitleKey(view));
	const [pinnedOnTop, setPinnedOnTop] = useState(false);

	const toggleAlwaysOnTop = () => {
		const next = !pinnedOnTop;
		setPinnedOnTop(next);
		void setCurrentWindowAlwaysOnTop(next).then((applied) => {
			setPinnedOnTop(applied);
		});
	};

	// Keep OS window caption in sync with locale (Host may have used a fallback).
	useEffect(() => {
		if (!isTauri()) return;
		void (async () => {
			try {
				const { getCurrentWindow } = await import("@tauri-apps/api/window");
				await getCurrentWindow().setTitle(title);
			} catch {
				// ignore
			}
		})();
	}, [title]);

	return (
		<div className="flex h-screen w-screen flex-col overflow-hidden bg-background">
			<WindowHeader>
				{isMac ? (
					<TrafficLightSpacer />
				) : (
					<div className="w-2 shrink-0 self-stretch" data-tauri-drag-region />
				)}
				<div
					className="min-w-0 flex-1 truncate px-2 text-sm font-medium text-muted-foreground"
					data-tauri-drag-region
				>
					{title}
				</div>
				{view === "agent" ? (
					<button
						type="button"
						aria-label={pinnedOnTop ? "Unpin window" : "Pin window on top"}
						title={pinnedOnTop ? "Unpin window" : "Pin window on top"}
						onClick={toggleAlwaysOnTop}
						className={`apple-press mr-1 flex size-6.5 items-center justify-center rounded-full ${
							pinnedOnTop
								? "bg-brand/15 text-brand ring-1 ring-inset ring-brand/25 hover:bg-brand/22"
								: "text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
						}`}
					>
						{pinnedOnTop ? (
							<PinOff className="size-3.5" />
						) : (
							<Pin className="size-3.5" />
						)}
					</button>
				) : null}
				<WindowControls />
			</WindowHeader>

			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				{!ready ? (
					<div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
						{t("windows.loading")}
					</div>
				) : view === "agent" ? (
					<Suspense fallback={null}>
						<AgentPanel
							vaultPath={vaultPath}
							selectedPath={selectedPath}
							selectedPaperTitle={selectedPaperTitle}
							vaultFilePaths={vaultFilePaths}
							vaultDirectoryPaths={vaultDirPaths}
							vaultPaperPaths={vaultPaperPaths}
							paperMetaByRelPath={paperMetaByRelPath}
							paperTreeLabelMode={paperTreeLabelMode}
							className="min-h-0 h-full"
							title={title}
							autoFocus
							onOpenAgentSettings={() => openSettingsWindow("agent")}
							onOpenSource={handleAgentOpenSource}
						/>
					</Suspense>
				) : view === "annotations" ? (
					<FeatureAnnotations
						selectedPath={selectedPath}
						vaultPath={vaultPath}
						vaultPaperPaths={vaultPaperPaths}
						refreshRevision={annotationsRevision}
					/>
				) : null}
			</div>
		</div>
	);
}
