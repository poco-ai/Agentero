/**
 * GitHub repository and upload schedule for one writing project. The upload
 * tab and its dialog share the same fields and preferences.
 */

import { LoaderCircle } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { WritingSyncFields } from "@/components/writing/writing-sync-fields";
import {
	normalizeBranch,
	parseGitHubRemote,
	type WritingGitHubSyncConfig,
} from "@/lib/vault/writing-sync-config";

export function WritingSyncForm({
	config,
	submitLabel,
	busy = false,
	disabled = false,
	onSaved,
}: {
	config: WritingGitHubSyncConfig | null;
	submitLabel?: string;
	busy?: boolean;
	disabled?: boolean;
	onSaved: (config: WritingGitHubSyncConfig) => void;
}) {
	const { t } = useTranslation(["settings", "sidebar"]);
	const id = useId();
	const parsed = config ? parseGitHubRemote(config.remote) : null;
	const [remote, setRemote] = useState(parsed?.label ?? "");
	const [branch, setBranch] = useState(config?.branch ?? "main");
	const [invalid, setInvalid] = useState(false);
	const [syncMode, setSyncMode] = useState(config?.mode ?? "onCompile");
	const [syncMinutes, setSyncMinutes] = useState(config?.intervalMinutes ?? 15);

	function save() {
		const nextRemote = parseGitHubRemote(remote);
		const nextBranch = normalizeBranch(branch);
		if (!nextRemote || !nextBranch) {
			setInvalid(true);
			return;
		}
		onSaved({
			remote: nextRemote.remote,
			branch: nextBranch,
			mode: syncMode,
			intervalMinutes: syncMinutes,
		});
	}

	return (
		<form
			className="flex flex-col gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				save();
			}}
		>
			<WritingSyncFields
				id={id}
				remote={remote}
				branch={branch}
				mode={syncMode}
				intervalMinutes={syncMinutes}
				invalid={invalid}
				disabled={disabled || busy}
				onRemoteChange={(value) => {
					setRemote(value);
					setInvalid(false);
				}}
				onBranchChange={(value) => {
					setBranch(value);
					setInvalid(false);
				}}
				onModeChange={setSyncMode}
				onIntervalChange={setSyncMinutes}
			/>
			<div className="flex items-center gap-3">
				{invalid ? (
					<p className="text-destructive text-xs leading-snug">
						{t("sidebar:writing.syncInvalid")}
					</p>
				) : null}
				<Button type="submit" className="ml-auto" disabled={disabled || busy}>
					{busy ? (
						<>
							<LoaderCircle className="animate-spin" aria-hidden />
							{t("sidebar:writing.syncing")}
						</>
					) : (
						(submitLabel ?? t("writing.save"))
					)}
				</Button>
			</div>
		</form>
	);
}
