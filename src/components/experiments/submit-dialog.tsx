/**
 * New-experiment dialog: prompt, node picker, GPU ask, busy override.
 * The launch is resolved host-side (opencode headless in this stage), so the
 * form stays intentionally small — no secondary explanations.
 */

import { CirclePause, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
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
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { commands, type NodeTarget } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApiResult } from "@/lib/core/ipc";
import { notifyError } from "@/lib/core/notify";

export interface SubmitDialogProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	vaultPath: string;
	nodes: NodeTarget[];
	onSubmitted: () => void;
}

export function SubmitDialog({
	open,
	onOpenChange,
	vaultPath,
	nodes,
	onSubmitted,
}: SubmitDialogProps) {
	const { t } = useTranslation("experiments");
	const [prompt, setPrompt] = useState("");
	const [title, setTitle] = useState("");
	const [gpus, setGpus] = useState("0");
	const [gpuMem, setGpuMem] = useState("0");
	const [force, setForce] = useState(false);
	const [target, setTarget] = useState("");
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (open && !target && nodes.length > 0) {
			setTarget(nodes[0].sessionId);
		}
	}, [open, target, nodes]);

	const submit = async () => {
		if (!target || !prompt.trim()) return;
		setSubmitting(true);
		try {
			await callApiResult(() =>
				commands.experimentsSubmit({
					vault: vaultPath,
					target,
					prompt,
					title: title.trim() || null,
					agent: "opencode",
					gpus: Number.parseInt(gpus, 10) || 0,
					gpuMemGb: Number.parseInt(gpuMem, 10) || 0,
					force,
					requestId: crypto.randomUUID(),
				}),
			);
			onSubmitted();
			onOpenChange(false);
			setPrompt("");
			setTitle("");
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("submitTitle")}</DialogTitle>
				</DialogHeader>
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="experiment-prompt">{t("prompt")}</Label>
						<Textarea
							id="experiment-prompt"
							value={prompt}
							onChange={(event) => setPrompt(event.target.value)}
							placeholder={t("promptPlaceholder")}
							rows={5}
							className="resize-none"
						/>
					</div>
					<div className="flex gap-2">
						<div className="flex-1">
							<Label htmlFor="experiment-node">{t("node")}</Label>
							<div className="mt-1.5 flex flex-wrap gap-1">
								{nodes.map((node) => (
									<button
										key={node.sessionId}
										type="button"
										onClick={() => setTarget(node.sessionId)}
										className={`rounded border px-2 py-1 text-xs ${
											target === node.sessionId
												? "border-primary bg-primary/10 text-primary"
												: "border-border text-muted-foreground hover:text-foreground"
										}`}
										title={node.remotePath}
									>
										{node.destination || node.remotePath}
									</button>
								))}
							</div>
						</div>
					</div>
					<div className="flex gap-2">
						<div className="w-24">
							<Label htmlFor="experiment-gpus">{t("gpus")}</Label>
							<Input
								id="experiment-gpus"
								type="number"
								min={0}
								value={gpus}
								onChange={(event) => setGpus(event.target.value)}
							/>
						</div>
						<div className="w-28">
							<Label htmlFor="experiment-gpu-mem">{t("gpuMem")}</Label>
							<Input
								id="experiment-gpu-mem"
								type="number"
								min={0}
								value={gpuMem}
								onChange={(event) => setGpuMem(event.target.value)}
							/>
						</div>
						<div className="flex items-end pb-1">
							<Label
								htmlFor="experiment-force"
								className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
							>
								<CirclePause className="size-3.5" aria-hidden />
								{t("force")}
								<Switch
									id="experiment-force"
									checked={force}
									onCheckedChange={setForce}
								/>
							</Label>
						</div>
					</div>
				</div>
				<DialogFooter>
					<Button variant="outline" onClick={() => onOpenChange(false)}>
						{t("cancel")}
					</Button>
					<Button
						disabled={submitting || !prompt.trim() || !target}
						onClick={() => void submit()}
					>
						{submitting ? (
							<Loader2 className="size-4 animate-spin" aria-hidden />
						) : null}
						{t("submit")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
