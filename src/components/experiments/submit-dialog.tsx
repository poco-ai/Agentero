/**
 * New-experiment dialog: prompt and machine picker.
 * The launch is resolved host-side (opencode headless in this stage), so the
 * form stays intentionally small — no secondary explanations.
 */

import { Loader2, Search, Server } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
	commands,
	type NodeSnapshot,
	type NodeTarget,
} from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApiResult } from "@/lib/core/ipc";
import { notifyError } from "@/lib/core/notify";
import { nodeSnapshot } from "@/lib/vault/remote/nodes";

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
	const [targets, setTargets] = useState<string[]>([]);
	const [query, setQuery] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [summaries, setSummaries] = useState<Record<string, NodeSnapshot>>({});

	// Default to the first machine; drop selections whose node went away.
	useEffect(() => {
		if (!open) return;
		setTargets((prev) => {
			const alive = prev.filter((id) =>
				nodes.some((node) => node.sessionId === id),
			);
			if (alive.length > 0) return alive;
			return nodes.length > 0 ? [nodes[0].sessionId] : [];
		});
	}, [open, nodes]);

	// One snapshot per machine when the dialog opens; no polling here.
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setSummaries({});
		for (const node of nodes) {
			void nodeSnapshot(node.sessionId)
				.then((snapshot) => {
					if (!cancelled) {
						setSummaries((prev) => ({ ...prev, [node.sessionId]: snapshot }));
					}
				})
				.catch(() => {});
		}
		return () => {
			cancelled = true;
		};
	}, [open, nodes]);

	const summary = (node: NodeTarget) => {
		const snapshot = summaries[node.sessionId];
		if (!snapshot) return null;
		const gpu =
			snapshot.gpus.length === 0
				? t("snapshot.noGpu")
				: t("snapshot.gpuFree", {
						free: snapshot.gpus.filter((gpu) => gpu.procs.length === 0).length,
						total: snapshot.gpus.length,
					});
		const load =
			snapshot.load1 != null
				? ` · ${t("snapshot.load", { value: snapshot.load1.toFixed(1) })}`
				: "";
		return `${gpu}${load}`;
	};

	const groups = useMemo(() => {
		const needle = query.trim().toLowerCase();
		const map = new Map<string, NodeTarget[]>();
		for (const node of nodes) {
			const host = node.destination || node.remotePath;
			if (
				needle &&
				!`${host} ${node.remotePath}`.toLowerCase().includes(needle)
			) {
				continue;
			}
			const bucket = map.get(host);
			if (bucket) bucket.push(node);
			else map.set(host, [node]);
		}
		return [...map.entries()];
	}, [nodes, query]);

	const toggle = (sessionId: string) => {
		setTargets((prev) =>
			prev.includes(sessionId)
				? prev.filter((id) => id !== sessionId)
				: [...prev, sessionId],
		);
	};

	const submit = async () => {
		const chosen = nodes.filter((node) => targets.includes(node.sessionId));
		if (chosen.length === 0 || !prompt.trim()) return;
		setSubmitting(true);
		let ok = 0;
		try {
			for (const node of chosen) {
				try {
					await callApiResult(() =>
						commands.experimentsSubmit({
							vault: vaultPath,
							target: node.sessionId,
							prompt,
							title: null,
							agent: "opencode",
							requestId: crypto.randomUUID(),
						}),
					);
					ok += 1;
				} catch (error) {
					notifyError(errorText(error));
				}
			}
			if (ok > 0) {
				onSubmitted();
				onOpenChange(false);
				setPrompt("");
			}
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
				<div className="flex flex-col gap-4">
					<div className="flex flex-col gap-2">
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
					<div className="flex flex-col gap-2">
						<Label htmlFor="experiment-node-filter">{t("node")}</Label>
						{nodes.length === 0 ? (
							<p className="text-muted-foreground text-xs">{t("noNodes")}</p>
						) : (
							<>
								<div className="relative">
									<Search
										className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
										aria-hidden
									/>
									<Input
										id="experiment-node-filter"
										value={query}
										onChange={(event) => setQuery(event.target.value)}
										placeholder={t("filterNodes")}
										className="pl-8"
									/>
								</div>
								<div className="max-h-44 overflow-auto rounded-lg border border-border">
									{groups.length === 0 ? (
										<p className="px-3 py-2 text-muted-foreground text-xs">
											{t("noNodes")}
										</p>
									) : (
										groups.map(([host, list]) => (
											<div key={host}>
												<div className="flex items-center gap-1.5 border-b border-border/50 bg-muted/40 px-2.5 py-1 text-muted-foreground text-xs">
													<Server className="size-3" aria-hidden />
													<span className="truncate">{host}</span>
												</div>
												{list.map((node) => {
													const id = `experiment-node-${node.sessionId}`;
													return (
														<label
															key={node.sessionId}
															htmlFor={id}
															className="flex cursor-pointer items-center gap-2 border-b border-border/40 px-2.5 py-1.5 last:border-b-0 hover:bg-muted/40"
														>
															<Checkbox
																id={id}
																checked={targets.includes(node.sessionId)}
																onCheckedChange={() => toggle(node.sessionId)}
															/>
															<span className="min-w-0 flex-1 truncate text-xs">
																{node.remotePath}
															</span>
															{summary(node) ? (
																<span className="shrink-0 text-muted-foreground text-[11px]">
																	{summary(node)}
																</span>
															) : null}
														</label>
													);
												})}
											</div>
										))
									)}
								</div>
							</>
						)}
					</div>
				</div>
				<div className="flex justify-end gap-2 pt-1">
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{t("cancel")}
					</Button>
					<Button
						disabled={submitting || !prompt.trim() || targets.length === 0}
						onClick={() => void submit()}
					>
						{submitting ? (
							<Loader2 className="size-4 animate-spin" aria-hidden />
						) : null}
						{t("submit")}
						{targets.length > 1 ? ` · ${targets.length}` : ""}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
