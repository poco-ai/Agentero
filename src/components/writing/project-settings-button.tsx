import { Settings2 } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { SiGithub } from "react-icons/si";
import { TreeRowActionButton } from "@/components/sidebar/tree-row-action-button";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { WritingSyncFields } from "@/components/writing/writing-sync-fields";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/shell/notify";
import { joinVaultPath, vaultRelativePath } from "@/lib/vault/path";
import { openWritingFile } from "@/lib/workspace/navigation";
import {
	clearWritingGitHub,
	readLegacyWritingGitHubSyncConfig,
} from "@/lib/writing/github";
import {
	type ExplicitWritingProject,
	explicitWritingProjectForPath,
	hasWritingMainFile,
	isWritingCompiler,
	parseWritingManifest,
	WRITING_COMPILERS,
	writeWritingManifest,
} from "@/lib/writing/project-manifest";
import { copyWritingProject } from "@/lib/writing/projects";
import {
	normalizeBranch,
	parseGitHubRemote,
	type WritingGitHubSyncConfig,
} from "@/lib/writing/sync-config";
import type { WritingSyncMode } from "@/lib/writing/sync-prefs";
import { bumpWritingTreeRevision } from "@/lib/writing/tree-target";

export function ProjectSettingsButton({
	vault,
	project,
}: {
	vault: string;
	project: ExplicitWritingProject;
}) {
	const { t } = useTranslation(["sidebar", "settings"]);
	const [open, setOpen] = useState(false);
	const [copyName, setCopyName] = useState<string | null>(null);
	const [draft, setDraft] = useState(project.manifest);
	const [busy, setBusy] = useState(false);
	const [invalidSync, setInvalidSync] = useState(false);
	const nameId = useId();
	const mainId = useId();
	const compilerId = useId();
	const syncId = useId();
	const projectRelative = vaultRelativePath(vault, project.directory);
	const storedSync =
		project.manifest.githubSync ??
		(projectRelative
			? readLegacyWritingGitHubSyncConfig(vault, projectRelative)
			: null);
	const [remote, setRemote] = useState(
		storedSync ? (parseGitHubRemote(storedSync.remote)?.label ?? "") : "",
	);
	const [branch, setBranch] = useState(storedSync?.branch ?? "main");
	const [syncMode, setSyncMode] = useState<WritingSyncMode>(
		storedSync?.mode ?? "onCompile",
	);
	const [syncMinutes, setSyncMinutes] = useState(
		storedSync?.intervalMinutes ?? 15,
	);

	function resetSyncFields() {
		const current =
			project.manifest.githubSync ??
			(projectRelative
				? readLegacyWritingGitHubSyncConfig(vault, projectRelative)
				: null);
		setRemote(current ? (parseGitHubRemote(current.remote)?.label ?? "") : "");
		setBranch(current?.branch ?? "main");
		setSyncMode(current?.mode ?? "onCompile");
		setSyncMinutes(current?.intervalMinutes ?? 15);
		setInvalidSync(false);
	}

	async function save() {
		if (busy) return;
		let githubSync: WritingGitHubSyncConfig | undefined;
		if (remote.trim()) {
			const parsed = parseGitHubRemote(remote);
			const nextBranch = normalizeBranch(branch);
			if (!parsed || !nextBranch) {
				setInvalidSync(true);
				return;
			}
			githubSync = {
				remote: parsed.remote,
				branch: nextBranch,
				mode: syncMode,
				intervalMinutes: syncMinutes,
			};
		}
		setBusy(true);
		try {
			const current = await explicitWritingProjectForPath(
				vault,
				project.directory,
				true,
			);
			if (current?.manifest.projectId !== project.manifest.projectId)
				throw new Error(t("writing.invalidProjectConfig"));
			const nextDraft = { ...draft };
			delete nextDraft.githubSync;
			if (githubSync) nextDraft.githubSync = githubSync;
			const manifest = parseWritingManifest(JSON.stringify(nextDraft));
			const candidate = {
				...current,
				manifest,
				root: joinVaultPath(current.directory, manifest.mainFile),
			};
			if (!(await hasWritingMainFile(vault, candidate)))
				throw new Error(t("writing.missingMainFile"));
			await writeWritingManifest(current.directory, manifest);
			if (!githubSync && projectRelative)
				clearWritingGitHub(vault, projectRelative);
			bumpWritingTreeRevision();
			window.dispatchEvent(new Event("storage"));
			setOpen(false);
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setBusy(false);
		}
	}

	async function copy() {
		if (busy || copyName === null) return;
		setBusy(true);
		try {
			const result = await copyWritingProject(vault, project, copyName);
			if (!result.ok) {
				notifyError(
					result.reason === "exists"
						? t("fileTree.alreadyExists", { name: copyName.trim() })
						: result.message || t("writing.createFailed"),
				);
				return;
			}
			setOpen(false);
			openWritingFile(result.rootFile, result.rootFile);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next) {
					setDraft(project.manifest);
					setCopyName(null);
					resetSyncFields();
				}
				setOpen(next);
			}}
		>
			<TreeRowActionButton
				label={t("writing.projectSettings")}
				trigger={(button) => <DialogTrigger asChild>{button}</DialogTrigger>}
			>
				<Settings2 className="size-3.5" aria-hidden />
			</TreeRowActionButton>
			<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
				<DialogTitle>
					{t(
						copyName === null
							? "writing.projectSettings"
							: "writing.copyProject",
					)}
				</DialogTitle>
				{copyName !== null ? (
					<form
						className="flex flex-col gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							void copy();
						}}
					>
						<label htmlFor={nameId}>{t("writing.projectName")}</label>
						<Input
							id={nameId}
							value={copyName}
							onChange={(event) => setCopyName(event.target.value)}
						/>
						<DialogFooter>
							<Button type="submit" disabled={busy || !copyName.trim()}>
								{t("writing.create")}
							</Button>
						</DialogFooter>
					</form>
				) : (
					<form
						className="flex flex-col gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							void save();
						}}
					>
						<label htmlFor={nameId}>{t("writing.projectName")}</label>
						<Input
							id={nameId}
							value={draft.name}
							onChange={(event) =>
								setDraft({ ...draft, name: event.target.value })
							}
						/>
						<label htmlFor={mainId}>{t("writing.mainFile")}</label>
						<Input
							id={mainId}
							value={draft.mainFile}
							onChange={(event) =>
								setDraft({ ...draft, mainFile: event.target.value })
							}
						/>
						<label htmlFor={compilerId}>{t("writing.compiler")}</label>
						<Select
							value={draft.compiler}
							onValueChange={(value) => {
								if (isWritingCompiler(value))
									setDraft({ ...draft, compiler: value });
							}}
						>
							<SelectTrigger id={compilerId}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{WRITING_COMPILERS.map((engine) => (
									<SelectItem key={engine} value={engine}>
										{engine}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<div className="mt-1 flex flex-col gap-3 border-t border-border pt-4">
							<h3 className="flex items-center gap-2 font-medium text-sm">
								<SiGithub
									className="size-4 shrink-0 text-muted-foreground"
									aria-hidden
								/>
								{t("writing.syncSettings")}
							</h3>
							<p className="text-muted-foreground text-xs leading-relaxed">
								{t("writing.syncSetupHint")}
							</p>
							<WritingSyncFields
								id={syncId}
								remote={remote}
								branch={branch}
								mode={syncMode}
								intervalMinutes={syncMinutes}
								disabled={busy}
								invalid={invalidSync}
								onRemoteChange={(value) => {
									setRemote(value);
									setInvalidSync(false);
								}}
								onBranchChange={(value) => {
									setBranch(value);
									setInvalidSync(false);
								}}
								onModeChange={setSyncMode}
								onIntervalChange={setSyncMinutes}
							/>
							{invalidSync ? (
								<p className="text-destructive text-xs leading-snug">
									{t("writing.syncInvalid")}
								</p>
							) : null}
						</div>
						<DialogFooter>
							<Button
								type="button"
								variant="outline"
								disabled={busy}
								onClick={() =>
									setCopyName(
										t("writing.copyName", { name: project.manifest.name }),
									)
								}
							>
								{t("writing.copyProject")}
							</Button>
							<Button type="submit" disabled={busy}>
								{t("writing.projectSave")}
							</Button>
						</DialogFooter>
					</form>
				)}
			</DialogContent>
		</Dialog>
	);
}
