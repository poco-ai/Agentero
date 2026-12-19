/** Dialog to propose or immediately start a Run inside a Campaign. */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { useLabStore } from "@/hooks/use-lab-store";
import { errorText } from "@/lib/core/error";
import type { LabCampaign, LabRun } from "@/lib/experiments/lab-store";
import { notifyError } from "@/lib/platform/notify";

export function NewRunDialog({
	open,
	onOpenChange,
	vaultPath,
	campaign,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	vaultPath: string;
	campaign: LabCampaign;
	onCreated?: (run: LabRun) => void;
}) {
	const { t } = useTranslation("experiments");
	const machines = useLabStore((s) => s.machines);
	const probesById = useLabStore((s) => s.probesById);
	const proposeRun = useLabStore((s) => s.proposeRun);
	const startRun = useLabStore((s) => s.startRun);

	const [title, setTitle] = useState("");
	const [hypothesis, setHypothesis] = useState("");
	const [machineId, setMachineId] = useState(
		campaign.defaultMachine ?? "local",
	);
	const [workdir, setWorkdir] = useState(campaign.repoPath ?? "");
	const [command, setCommand] = useState("");
	const [gpus, setGpus] = useState("1");
	const [useWorktree, setUseWorktree] = useState(campaign.kind === "ml");
	const [startNow, setStartNow] = useState(true);
	const [submitting, setSubmitting] = useState(false);
	const manual = campaign.kind === "eln";

	const submit = async () => {
		const trimmedTitle = title.trim();
		if (!trimmedTitle) return;
		setSubmitting(true);
		try {
			const proposed = await proposeRun({
				vault: vaultPath,
				campaignId: campaign.id,
				title: trimmedTitle,
				hypothesis: hypothesis.trim() || null,
				machineId: manual ? null : machineId || null,
				workdir: manual ? null : workdir.trim() || null,
				command: manual ? null : command.trim() || null,
				gpus: manual ? 0 : Number(gpus) || 0,
				useWorktree: manual ? false : useWorktree,
				params: {},
			});
			let finalRun = proposed;
			if (!manual && startNow && command.trim()) {
				finalRun = await startRun({
					vault: vaultPath,
					campaignId: campaign.id,
					runId: proposed.id,
				});
			}
			onOpenChange(false);
			setTitle("");
			setHypothesis("");
			setCommand("");
			onCreated?.(finalRun);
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
					<DialogTitle>{t("run.newTitle")}</DialogTitle>
				</DialogHeader>

				<div className="flex flex-col gap-3 text-xs">
					<div className="flex flex-col gap-1">
						<Label>{t("run.titleLabel")}</Label>
						<Input
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							placeholder={t("run.titlePlaceholder")}
						/>
					</div>

					<div className="flex flex-col gap-1">
						<Label>{t("run.hypothesisLabel")}</Label>
						<Textarea
							rows={2}
							value={hypothesis}
							onChange={(e) => setHypothesis(e.target.value)}
							placeholder={t("run.hypothesisPlaceholder")}
						/>
					</div>

					{manual ? (
						<p className="rounded-md border bg-muted/30 px-3 py-2 text-muted-foreground">
							{t("run.manualHint")}
						</p>
					) : (
						<>
							<div className="grid grid-cols-3 gap-2">
								<div className="col-span-2 flex flex-col gap-1">
									<Label>{t("run.machineLabel")}</Label>
									<select
										value={machineId}
										onChange={(e) => setMachineId(e.target.value)}
										className="h-9 rounded-md border bg-background px-2 text-xs"
									>
										{machines.map((m) => {
											const probe = probesById[m.id];
											const gpuTag = probe?.gpus.length
												? ` · ${probe.gpus.length} GPU`
												: "";
											return (
												<option key={m.id} value={m.id}>
													{m.id}
													{m.label ? ` (${m.label})` : ""}
													{gpuTag}
												</option>
											);
										})}
									</select>
								</div>
								<div className="flex flex-col gap-1">
									<Label>{t("run.gpusLabel")}</Label>
									<Input
										type="number"
										min={0}
										value={gpus}
										onChange={(e) => setGpus(e.target.value)}
									/>
								</div>
							</div>

							<div className="flex flex-col gap-1">
								<Label>{t("run.workdirLabel")}</Label>
								<Input
									value={workdir}
									onChange={(e) => setWorkdir(e.target.value)}
									placeholder="~/projects/my-model"
								/>
							</div>

							<div className="flex flex-col gap-1">
								<Label>{t("run.commandLabel")}</Label>
								<Textarea
									rows={2}
									className="font-mono text-[11px]"
									value={command}
									onChange={(e) => setCommand(e.target.value)}
									placeholder="python train.py --lr 3e-4"
								/>
							</div>

							<div className="flex flex-wrap items-center gap-4 pt-1">
								<div className="flex items-center gap-2">
									<Checkbox
										id="new-run-worktree"
										checked={useWorktree}
										onCheckedChange={(v) => setUseWorktree(v === true)}
									/>
									<label htmlFor="new-run-worktree">
										{t("run.worktreeLabel")}
									</label>
								</div>
								<div className="flex items-center gap-2">
									<Checkbox
										id="new-run-start-now"
										checked={startNow}
										onCheckedChange={(v) => setStartNow(v === true)}
										disabled={!command.trim()}
									/>
									<label htmlFor="new-run-start-now">
										{t("run.startNowLabel")}
									</label>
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
						{manual
							? t("run.saveRecord")
							: startNow && command.trim()
								? t("run.launch")
								: t("run.propose")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
