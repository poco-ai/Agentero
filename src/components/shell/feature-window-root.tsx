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
import { useStore } from "zustand";
import { registerPdfTurnFinalizers } from "@/app/bootstrap/pdf-turn-finalizers";
import {
	clearPopoutVaultStores,
	registerPopoutVaultResets,
} from "@/app/bootstrap/popout-vault-reset";
import {
	noteExternalLibraryPaths,
	noteTreePaths,
	noteWikiPath,
} from "@/app/bootstrap/refresh-wave";
import { TrafficLightSpacer } from "@/components/shell/traffic-light-spacer";
import { WindowControls } from "@/components/shell/window-controls";
import { WindowHeader } from "@/components/shell/window-header";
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
import { initLifecycleBridge } from "@/lib/lifecycle";
import { libraryStore, refreshLibrary } from "@/lib/paper/library-store";
import { notifyError } from "@/lib/platform/notify";
import { isMacOS, isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import { settingsStore } from "@/lib/settings/store";
import { closeCurrentWindow } from "@/lib/shell/close-window";
import { openSettingsWindow } from "@/lib/shell/settings-window";
import { resolveShortcutId } from "@/lib/shell/shortcuts";
import { setAgentPanelMounted } from "@/lib/shell/ui-store";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import {
	getVaultPath,
	refreshTree,
	setVaultPath,
	vaultStore,
} from "@/lib/vault/store";
import {
	rebuildWikiAndNotify,
	shouldIgnoreInternalRenameEvent,
} from "@/lib/wiki/store";
import {
	type FeatureViewType,
	readFeatureWindowView,
	setCurrentWindowAlwaysOnTop,
} from "@/lib/workspace/feature-window";
import { attachWindowToVault } from "@/lib/workspace/vault-actions";
import {
	listenWorkspaceActive,
	type WorkspaceActiveChangedPayload,
} from "@/lib/workspace/workspace-broadcast";

const AgentPanel = lazy(() =>
	import("@/components/agent/agent-panel").then((m) => ({
		default: m.AgentPanel,
	})),
);
const FeatureAnnotations = lazy(() =>
	import("@/components/shell/feature-annotations").then((m) => ({
		default: m.FeatureAnnotations,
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
	void import("@/lib/workspace/viewer-actions").then((m) =>
		m.openCitation(source),
	);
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
	const previous = getVaultPath();
	const alreadyOpen = vaultPathsMatch(previous, vault);
	await attachWindowToVault(vault);
	if (ticket !== hold.current()) return;
	const opened = vaultPathsMatch(getVaultPath(), vault);
	if (opened) await hold.adopt(vault, ticket);
	if (ticket !== hold.current()) return;
	if (!opened && (previous || !refreshIfUnopened)) return;
	await refreshTree(vault);
	// A real attach already rebuilt the Wiki in attachWindowToVault.
	if (ticket !== hold.current()) return;
	if ((alreadyOpen || !opened) && !isRemoteVaultHandle(vault)) {
		await rebuildWikiAndNotify(vault);
	}
	if (ticket === hold.current()) await refreshLibrary();
}

export function FeatureWindowRoot() {
	useInteractiveTasks();
	useEffect(registerPopoutVaultResets, []);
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

	const vaultPath = useStore(vaultStore, (s) => s.vaultPath);
	const vaultFilePaths = useStore(vaultStore, (s) => s.vaultFilePaths);
	const vaultDirPaths = useStore(vaultStore, (s) => s.vaultDirPaths);
	const vaultPaperPaths = useStore(vaultStore, (s) => s.vaultPaperPaths);
	const paperMetaByRelPath = useStore(
		libraryStore,
		(s) => s.paperMetaByRelPath,
	);
	const paperTreeLabelMode = useStore(
		settingsStore,
		(s) => s.paperTreeLabelMode,
	);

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
		void opening.catch(notifyError).finally(() => {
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
					// Every intent supersedes earlier attaches, even A → B → A or
					// clearing the selection while the previous hold is pending.
					const ticket = vaultHold.claim();
					const next = payload.vaultPath?.trim() ?? "";
					void vaultHold
						.enqueue(ticket, async () => {
							if (!next) {
								const current = getVaultPath();
								if (current) {
									clearPopoutVaultStores(current);
									setVaultPath(null);
								}
								await vaultHold.adopt("", ticket);
							} else if (
								!vaultPathsMatch(getVaultPath(), next) ||
								!vaultHold.holds(next)
							) {
								await openFeatureVault(next, vaultHold, ticket, false);
							}
							if (ticket !== vaultHold.current()) return;
							if (
								!next ||
								(vaultPathsMatch(getVaultPath(), next) && vaultHold.holds(next))
							)
								setFollowed(payload);
						})
						.catch(notifyError);
				}),
			),
		[vaultHold],
	);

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

	const attached = vaultPathsMatch(vaultPath, followed.vaultPath);
	const selectedPath = attached ? followed.path : null;
	const selectedPaperTitle = attached ? (followed.paperTitle ?? null) : null;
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
					<Suspense fallback={null}>
						<FeatureAnnotations
							selectedPath={selectedPath}
							vaultPath={vaultPath}
							vaultPaperPaths={vaultPaperPaths}
							refreshRevision={annotationsRevision}
						/>
					</Suspense>
				) : null}
			</div>
		</div>
	);
}
