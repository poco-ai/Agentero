/** Shared GitHub repository and schedule fields for project settings and sync. */

import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	WRITING_SYNC_INTERVALS,
	type WritingSyncMode,
} from "@/lib/writing/sync-prefs";

export function WritingSyncFields({
	id,
	remote,
	branch,
	mode,
	intervalMinutes,
	disabled = false,
	invalid = false,
	onRemoteChange,
	onBranchChange,
	onModeChange,
	onIntervalChange,
}: {
	id: string;
	remote: string;
	branch: string;
	mode: WritingSyncMode;
	intervalMinutes: number;
	disabled?: boolean;
	invalid?: boolean;
	onRemoteChange: (value: string) => void;
	onBranchChange: (value: string) => void;
	onModeChange: (value: WritingSyncMode) => void;
	onIntervalChange: (value: number) => void;
}) {
	const { t } = useTranslation(["settings", "sidebar"]);
	return (
		<>
			<div className="flex flex-col gap-1.5">
				<Label
					htmlFor={`${id}-remote`}
					className="text-muted-foreground text-xs"
				>
					{t("sidebar:writing.syncRemote")}
				</Label>
				<Input
					id={`${id}-remote`}
					value={remote}
					placeholder={t("sidebar:writing.syncRemotePlaceholder")}
					autoCapitalize="off"
					autoCorrect="off"
					spellCheck={false}
					disabled={disabled}
					aria-invalid={invalid || undefined}
					onChange={(event) => onRemoteChange(event.target.value)}
				/>
			</div>
			<div className="grid grid-cols-2 gap-3">
				<div className="flex flex-col gap-1.5">
					<Label
						htmlFor={`${id}-branch`}
						className="text-muted-foreground text-xs"
					>
						{t("sidebar:writing.syncBranch")}
					</Label>
					<Input
						id={`${id}-branch`}
						value={branch}
						autoCapitalize="off"
						autoCorrect="off"
						spellCheck={false}
						disabled={disabled}
						aria-invalid={invalid || undefined}
						onChange={(event) => onBranchChange(event.target.value)}
					/>
				</div>
				<div className="flex flex-col gap-1.5">
					<Label
						htmlFor={`${id}-mode`}
						className="text-muted-foreground text-xs"
					>
						{t("settings:writing.uploadMode")}
					</Label>
					<Select
						value={mode}
						disabled={disabled}
						onValueChange={(value) => {
							if (
								value === "manual" ||
								value === "onCompile" ||
								value === "interval"
							) {
								onModeChange(value);
							}
						}}
					>
						<SelectTrigger id={`${id}-mode`} className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent position="popper" align="start">
							<SelectItem value="manual">
								{t("settings:writing.uploadManual")}
							</SelectItem>
							<SelectItem value="onCompile">
								{t("settings:writing.uploadOnCompile")}
							</SelectItem>
							<SelectItem value="interval">
								{t("settings:writing.uploadInterval")}
							</SelectItem>
						</SelectContent>
					</Select>
				</div>
			</div>
			{mode === "interval" ? (
				<div className="flex flex-col gap-1.5">
					<Label
						htmlFor={`${id}-every`}
						className="text-muted-foreground text-xs"
					>
						{t("settings:writing.uploadEvery")}
					</Label>
					<Select
						value={String(intervalMinutes)}
						disabled={disabled}
						onValueChange={(value) => {
							const minutes = Number(value);
							if (WRITING_SYNC_INTERVALS.some((item) => item === minutes)) {
								onIntervalChange(minutes);
							}
						}}
					>
						<SelectTrigger id={`${id}-every`} className="w-full">
							<SelectValue />
						</SelectTrigger>
						<SelectContent position="popper" align="start">
							{WRITING_SYNC_INTERVALS.map((minutes) => (
								<SelectItem key={minutes} value={String(minutes)}>
									{t("settings:writing.uploadMinutes", { count: minutes })}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			) : null}
		</>
	);
}
