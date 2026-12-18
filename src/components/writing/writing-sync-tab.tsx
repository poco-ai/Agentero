/**
 * Upload tab: connect GitHub and push one writing project without leaving the
 * canvas. The toolbar opens it when the project has no repository yet.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SiGithub } from "react-icons/si";
import { WritingSyncForm } from "@/components/writing/writing-sync-form";
import {
	useActiveWritingRoot,
	useWritingProject,
	useWritingProjectRelative,
} from "@/hooks/use-writing-project";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/shell/notify";
import {
	readLegacyWritingGitHubSyncConfig,
	writeWritingGitHub,
	writingGitHubLinkFromConfig,
} from "@/lib/writing/github";
import {
	parseWritingManifest,
	writeWritingManifest,
} from "@/lib/writing/project-manifest";
import { writeWritingSyncPrefs } from "@/lib/writing/sync-prefs";
import { bumpWritingTreeRevision } from "@/lib/writing/tree-target";
import { uploadWritingProject } from "@/lib/writing/upload";

export function WritingSyncTab({
	vaultPath,
	showHeader = true,
}: {
	vaultPath: string;
	/** The dialog renders its own title and hint. */
	showHeader?: boolean;
}) {
	const { t } = useTranslation("sidebar");
	const activeRoot = useActiveWritingRoot();
	const projectRelative = useWritingProjectRelative(vaultPath, activeRoot);
	const lookup = useWritingProject(vaultPath, activeRoot);
	const project = lookup.status === "ready" ? lookup.project : null;
	const [syncing, setSyncing] = useState(false);
	const legacy =
		vaultPath && projectRelative
			? readLegacyWritingGitHubSyncConfig(vaultPath, projectRelative)
			: null;
	const config = project?.manifest.githubSync ?? legacy;

	async function saveAndUpload(next: typeof config) {
		if (!projectRelative || !next) return;
		const link = writingGitHubLinkFromConfig(next);
		if (!link) return;
		setSyncing(true);
		try {
			if (project) {
				const manifest = parseWritingManifest(
					JSON.stringify({ ...project.manifest, githubSync: next }),
				);
				await writeWritingManifest(project.directory, manifest);
				bumpWritingTreeRevision();
			} else {
				// Legacy flat `thesis/` projects have no manifest to extend.
				writeWritingGitHub(vaultPath, projectRelative, link);
				writeWritingSyncPrefs(vaultPath, {
					mode: next.mode,
					intervalMinutes: next.intervalMinutes,
				});
			}
			// Writes in this window do not fire a real storage event, but older
			// consumers still read the legacy key while a project is loading.
			window.dispatchEvent(new Event("storage"));
			await uploadWritingProject(projectRelative, link);
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setSyncing(false);
		}
	}

	const form = (
		<WritingSyncForm
			key={config?.remote ?? config?.branch ?? "new"}
			config={config}
			submitLabel={t("writing.syncSave")}
			busy={syncing}
			disabled={!projectRelative}
			onSaved={(next) => void saveAndUpload(next)}
		/>
	);

	if (!showHeader) return form;

	return (
		<div className="h-full overflow-y-auto">
			<div className="mx-auto flex w-full max-w-md flex-col px-6 py-8">
				<h2 className="flex items-center gap-2 font-semibold text-base">
					<SiGithub
						className="size-4 shrink-0 text-muted-foreground"
						aria-hidden
					/>
					{t("writing.syncSetup")}
				</h2>
				<p className="mt-2 mb-6 text-muted-foreground text-sm leading-relaxed">
					{t("writing.syncSetupHint")}
				</p>
				{form}
			</div>
		</div>
	);
}
