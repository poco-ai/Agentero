/** Dialog to create a unified ML or ELN Campaign. */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type {
	AutonomyMode,
	CampaignKind,
	MetricDirection,
} from "@/generated/bindings";
import { useLabStore } from "@/hooks/use-lab-store";
import i18n from "@/i18n";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import type { LabCampaign } from "@/lib/experiments/lab-store";
import { notifyError } from "@/lib/platform/notify";

export function NewCampaignDialog({
	open,
	onOpenChange,
	vaultPath,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	vaultPath: string;
	onCreated?: (campaign: LabCampaign) => void;
}) {
	const { t } = useTranslation("experiments");
	const machines = useLabStore((s) => s.machines);
	const createCampaign = useLabStore((s) => s.createCampaign);

	const [title, setTitle] = useState("");
	const [goal, setGoal] = useState("");
	const [kind, setKind] = useState<CampaignKind>("ml");
	const [autonomy, setAutonomy] = useState<AutonomyMode>("copilot");
	const [defaultMachine, setDefaultMachine] = useState<string>("local");
	const [repoPath, setRepoPath] = useState("");
	const [baseBranch, setBaseBranch] = useState("");
	const [envCmd, setEnvCmd] = useState("");
	const [metricName, setMetricName] = useState("");
	const [direction, setDirection] = useState<MetricDirection>("higher");
	const [baseline, setBaseline] = useState("");
	const [target, setTarget] = useState("");
	const [maxRuns, setMaxRuns] = useState("10");
	const [submitting, setSubmitting] = useState(false);

	const submit = async () => {
		const trimmed = title.trim();
		if (!trimmed) return;
		setSubmitting(true);
		try {
			const created = await createCampaign({
				vault: vaultPath,
				id: null,
				title: trimmed,
				goal: goal.trim() || null,
				kind,
				autonomy,
				metricName: metricName.trim() || null,
				metricDirection: metricName.trim() ? direction : null,
				metricBaseline: baseline.trim() ? Number(baseline) : null,
				metricTarget: target.trim() ? Number(target) : null,
				defaultMachine: defaultMachine || null,
				allowedMachines: defaultMachine ? [defaultMachine] : [],
				repoPath: repoPath.trim() || null,
				baseBranch: baseBranch.trim() || null,
				envCmd: envCmd.trim() || null,
				linkedPapers: [],
				linkedNotes: [],
				maxRuns: maxRuns.trim() ? Number(maxRuns) : null,
				maxDurationMins: null,
				locale: i18n.language,
			});
			onOpenChange(false);
			setTitle("");
			setGoal("");
			onCreated?.(created);
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("campaign.newTitle")}</DialogTitle>
				</DialogHeader>

				<div className="flex flex-col gap-3 text-xs">
					<div className="grid grid-cols-2 gap-2">
						{(["ml", "eln"] as const).map((k) => (
							<button
								key={k}
								type="button"
								onClick={() => {
									setKind(k);
									setAutonomy(k === "eln" ? "eln" : "copilot");
								}}
								className={cn(
									"rounded-md border px-3 py-2 text-left transition-colors",
									kind === k
										? "border-primary bg-primary/5 text-foreground"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								<div className="font-medium">{t(`campaign.kind.${k}`)}</div>
								<div className="mt-0.5 text-[11px] opacity-80">
									{t(`campaign.kindHint.${k}`)}
								</div>
							</button>
						))}
					</div>

					<div className="flex flex-col gap-1">
						<Label htmlFor="lab-camp-title">{t("campaign.titleLabel")}</Label>
						<Input
							id="lab-camp-title"
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							placeholder={t("campaign.titlePlaceholder")}
						/>
					</div>

					<div className="flex flex-col gap-1">
						<Label htmlFor="lab-camp-goal">{t("campaign.goalLabel")}</Label>
						<Textarea
							id="lab-camp-goal"
							rows={2}
							value={goal}
							onChange={(e) => setGoal(e.target.value)}
							placeholder={t("campaign.goalPlaceholder")}
						/>
					</div>

					<div className="grid grid-cols-3 gap-2">
						<div className="flex flex-col gap-1">
							<Label>{t("campaign.metricLabel")}</Label>
							<Input
								value={metricName}
								onChange={(e) => setMetricName(e.target.value)}
								placeholder="val_acc"
							/>
						</div>
						<div className="flex flex-col gap-1">
							<Label>{t("campaign.directionLabel")}</Label>
							<select
								value={direction}
								onChange={(e) =>
									setDirection(e.target.value as MetricDirection)
								}
								className="h-9 rounded-md border bg-background px-2 text-xs"
							>
								<option value="higher">{t("campaign.higher")}</option>
								<option value="lower">{t("campaign.lower")}</option>
							</select>
						</div>
						<div className="flex flex-col gap-1">
							<Label>{t("campaign.maxRunsLabel")}</Label>
							<Input
								type="number"
								min={1}
								value={maxRuns}
								onChange={(e) => setMaxRuns(e.target.value)}
							/>
						</div>
					</div>

					<div className="grid grid-cols-2 gap-2">
						<div className="flex flex-col gap-1">
							<Label>{t("campaign.baselineLabel")}</Label>
							<Input
								type="number"
								step="any"
								value={baseline}
								onChange={(e) => setBaseline(e.target.value)}
								placeholder="0.0"
							/>
						</div>
						<div className="flex flex-col gap-1">
							<Label>{t("campaign.targetLabel")}</Label>
							<Input
								type="number"
								step="any"
								value={target}
								onChange={(e) => setTarget(e.target.value)}
								placeholder="0.0"
							/>
						</div>
					</div>

					{kind === "ml" && (
						<>
							<div className="grid grid-cols-2 gap-2">
								<div className="flex flex-col gap-1">
									<Label>{t("campaign.machineLabel")}</Label>
									<select
										value={defaultMachine}
										onChange={(e) => setDefaultMachine(e.target.value)}
										className="h-9 rounded-md border bg-background px-2 text-xs"
									>
										{machines.map((m) => (
											<option key={m.id} value={m.id}>
												{m.label ? `${m.id} (${m.label})` : m.id}
											</option>
										))}
									</select>
								</div>
								<div className="flex flex-col gap-1">
									<Label>{t("campaign.branchLabel")}</Label>
									<Input
										value={baseBranch}
										onChange={(e) => setBaseBranch(e.target.value)}
										placeholder="main"
									/>
								</div>
							</div>
							<div className="grid grid-cols-2 gap-2">
								<div className="flex flex-col gap-1">
									<Label>{t("campaign.repoLabel")}</Label>
									<Input
										value={repoPath}
										onChange={(e) => setRepoPath(e.target.value)}
										placeholder="~/projects/my-model"
									/>
								</div>
								<div className="flex flex-col gap-1">
									<Label>{t("campaign.envLabel")}</Label>
									<Input
										value={envCmd}
										onChange={(e) => setEnvCmd(e.target.value)}
										placeholder="conda activate pt25"
									/>
								</div>
							</div>
						</>
					)}
				</div>

				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={submitting}
					>
						{t("cancel")}
					</Button>
					<Button
						onClick={() => void submit()}
						disabled={submitting || !title.trim()}
					>
						{t("campaign.create")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
