/** Source and compiled output share one workspace panel; neither can join a notes group alone. */
import { type ReactNode, useMemo, useState } from "react";
import {
	ResizableGroup,
	ResizableHandle,
	ResizablePanel,
} from "@/components/ui/resizable";
import { CitationAuditPanel } from "@/components/writing/audit/citation-audit-panel";
import {
	createWritingSelectionGroup,
	WritingSelectionGroupContext,
} from "@/components/writing/writing-selection-group";
import { usePersistedSplit } from "@/hooks/use-persisted-layout";
import { useTexRoot } from "@/hooks/use-tex-root";
import { useWritingCitationAudit } from "@/hooks/use-writing-citation-audit";
import { cn } from "@/lib/core/utils";
import { ProjectPdf } from "./project-pdf";
import { WritingCloudBuildPreview } from "./writing-cloud-build";
import {
	useWritingCloudContext,
	WritingCloudProvider,
} from "./writing-cloud-context";
import { WritingPdfBar } from "./writing-pdf-bar";
import { WritingSyncButtons } from "./writing-sync-buttons";

export function TexProjectView({
	sourcePath,
	projectRoot,
	vaultPath,
	active,
	panelId,
	children,
}: {
	sourcePath: string;
	projectRoot: string;
	vaultPath: string;
	active: boolean;
	panelId: string;
	children: ReactNode;
}) {
	const root = useTexRoot(projectRoot) ?? projectRoot;
	const [live, setLive] = useState(false);
	const [cloud, setCloud] = useState(false);
	const [rightPane, setRightPane] = useState<"pdf" | "audit">("pdf");
	const [auditMounted, setAuditMounted] = useState(false);
	useWritingCitationAudit(root, active, { resolvedRoot: true });
	const toggleAudit = () => {
		setAuditMounted(true);
		setRightPane((mode) => (mode === "audit" ? "pdf" : "audit"));
	};
	const { initialPrimaryPct, initialSecondaryPct, handleLayoutChanged } =
		usePersistedSplit("texSplitRatio", "project-source", 58);
	const [splitPosition, setSplitPosition] = useState(initialPrimaryPct);
	const selectionGroup = useMemo(createWritingSelectionGroup, []);
	return (
		<WritingSelectionGroupContext.Provider value={selectionGroup}>
			<WritingCloudProvider vault={vaultPath} root={root}>
				<div className="relative min-h-0 min-w-0 flex-1">
					<ResizableGroup
						orientation="horizontal"
						className="h-full min-h-0"
						onLayoutChange={(layout) =>
							setSplitPosition(layout["project-source"] ?? initialPrimaryPct)
						}
						onLayoutChanged={handleLayoutChanged}
					>
						<ResizablePanel
							id="project-source"
							defaultSize={String(initialPrimaryPct)}
							minSize="24"
							className="flex min-h-0 min-w-0 flex-col"
						>
							{children}
						</ResizablePanel>
						<ResizableHandle className="z-30" />
						<ResizablePanel
							id="project-preview"
							defaultSize={String(initialSecondaryPct)}
							minSize="20"
							className="flex min-h-0 min-w-0 flex-col"
						>
							<WritingCloudBuildPreview
								sourcePath={sourcePath}
								rootFile={root}
								vaultPath={vaultPath}
								active={active}
								panelId={panelId}
								cloud={cloud}
								onCloudChange={setCloud}
								local={
									<>
										<div className="flex h-9 shrink-0 items-stretch border-(--hairline) border-b bg-(--tab-strip-bg)">
											<WritingPdfBar
												rootFile={root}
												livePreview={live}
												onLivePreviewChange={setLive}
												auditOpen={rightPane === "audit"}
												onToggleAudit={toggleAudit}
												manageSync={active}
											/>
										</div>
										<div
											className={cn(
												"min-h-0 flex-1",
												rightPane === "audit" && "hidden",
											)}
										>
											<ProjectPdf
												key={root}
												rootFile={root}
												vaultPath={vaultPath}
												livePreview={live}
												active={active && rightPane === "pdf"}
												instanceId={panelId}
											/>
										</div>
										{auditMounted ? (
											<div
												className={cn(
													"min-h-0 flex-1",
													rightPane !== "audit" && "hidden",
												)}
											>
												<CitationAuditPanel
													panelId={panelId}
													projectRoot={root}
												/>
											</div>
										) : null}
									</>
								}
							/>
						</ResizablePanel>
					</ResizableGroup>
					{!live && rightPane === "pdf" && (
						<LocalSyncButtons
							cloud={cloud}
							activeFile={sourcePath}
							position={splitPosition}
						/>
					)}
				</div>
			</WritingCloudProvider>
		</WritingSelectionGroupContext.Provider>
	);
}

function LocalSyncButtons({
	cloud,
	activeFile,
	position,
}: {
	cloud: boolean;
	activeFile: string;
	position: number;
}) {
	const { session, state } = useWritingCloudContext();
	return cloud && session && state ? null : (
		<WritingSyncButtons activeFile={activeFile} position={position} />
	);
}
