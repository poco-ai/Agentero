import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	SettingsGroup,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import type { InstructionAction, InstructionPlan } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import { isTauri } from "@/lib/core/tauri";
import { vaultInstructions } from "@/lib/vault/instructions";

function Patch({ text }: { text: string }) {
	return (
		<pre
			dir="ltr"
			className="whitespace-pre-wrap break-all bg-muted/40 p-2 text-xs"
		>
			{Array.from(text.matchAll(/^(.*)$/gm), ({ 0: line, index: offset }) => (
				<span
					className={
						line.startsWith("+")
							? "bg-green-500/10"
							: line.startsWith("-")
								? "bg-red-500/10"
								: undefined
					}
					key={offset}
				>
					{line}
					{"\n"}
				</span>
			))}
		</pre>
	);
}

export function InstructionsBlock({
	path,
	label,
}: {
	path: string;
	label?: string;
}) {
	const { t } = useTranslation("settings", { keyPrefix: "agent.instructions" });
	const [plan, setPlan] = useState<InstructionPlan>();
	const [busy, setBusy] = useState(false);
	const [selected, setSelected] = useState<string[]>([]);
	const seq = useRef(0);
	const run = useCallback(
		async (
			action: InstructionAction,
			current?: InstructionPlan,
			ids: string[] = [],
		) => {
			const n = ++seq.current;
			setBusy(true);
			try {
				const next = await vaultInstructions(path, action, current, ids);
				if (n !== seq.current) return;
				setPlan(next);
				setSelected(action === "preview" ? ids : []);
				if (next.changed.length)
					notifySuccess(t("done", { names: next.changed.join(", ") }));
			} catch (e) {
				if (n === seq.current) {
					notifyError(errorText(e));
					setSelected([]);
				}
			} finally {
				if (n === seq.current) setBusy(false);
			}
		},
		[path, t],
	);
	useEffect(() => {
		if (!isTauri()) return;
		void run("inspect");
		return () => {
			seq.current++;
		};
	}, [run]);
	const packages = plan?.packages ?? [];
	const updates = packages.filter((p) => p.status === "update");
	const item =
		selected.length === 1
			? packages.find((p) => p.id === selected[0])
			: undefined;
	const statuses = [
		"current",
		"new",
		"missing",
		"removed",
		"update",
		"modified",
		"blocked",
		"unmanaged",
		"skipped",
	] as const;
	const conflict = plan?.diffs.some((d) => d.conflict);
	const canMerge =
		item?.status === "modified" &&
		item.managed &&
		(!item.version || (item.current != null && item.current < item.version)) &&
		!conflict &&
		plan?.diffs.some((d) => d.update);
	const apply =
		selected.length > 1 ||
		["new", "missing", "removed", "update"].includes(item?.status ?? "");
	return (
		<>
			<SettingsSectionLabel className="mt-4">{t("title")}</SettingsSectionLabel>
			<SettingsGroup>
				<div
					data-settings-row=""
					className="flex flex-col gap-2 px-3.5 py-2.5 text-sm"
					aria-busy={busy}
				>
					<div className="flex items-center gap-2">
						<div className="min-w-0 flex-1">
							<p className="truncate" title={label ?? path}>
								{label ?? path}
							</p>
							{plan && (
								<p className="text-muted-foreground text-xs">
									{t("summary", {
										updates: updates.length,
										modified: packages.filter((p) => p.status === "modified")
											.length,
										removed: packages.filter((p) => p.status === "removed")
											.length,
									})}
								</p>
							)}
						</div>
						<Button
							size="icon-sm"
							variant="ghost"
							aria-label={t("refresh")}
							disabled={busy}
							onClick={() => void run("inspect")}
						>
							<RefreshCw className="size-3.5" />
						</Button>
						{updates.length > 0 && !plan?.readonly && (
							<Button
								variant="outline"
								size="sm"
								disabled={busy}
								onClick={() =>
									void run(
										"preview",
										plan,
										updates.map((p) => p.id),
									)
								}
							>
								{t("reviewUpdates")}
							</Button>
						)}
					</div>
					{plan && (
						<>
							{plan.readonly ? (
								<p className="text-muted-foreground text-xs">{t("readonly")}</p>
							) : (
								<div className="flex items-center justify-between gap-2">
									<span>{t("auto")}</span>
									<Switch
										aria-label={t("auto")}
										disabled={busy}
										checked={plan.automatic}
										onCheckedChange={(v) =>
											void run(v ? "automatic" : "manual", plan)
										}
									/>
								</div>
							)}
							<details>
								<summary className="py-1 text-xs">
									{t("all", { count: packages.length })}
								</summary>
								{packages.map((p) => (
									<div
										className="flex items-center gap-2 border-t py-1.5 text-xs"
										key={p.id}
									>
										<span className="min-w-0 flex-1 truncate" title={p.id}>
											{p.id}
										</span>
										<span className="text-muted-foreground">
											{p.version
												? `v${p.current ?? "?"} → v${p.version} · `
												: ""}
											{t(
												`status.${statuses.find((s) => s === p.status) ?? "blocked"}`,
											)}
										</span>
										<Button
											variant="outline"
											size="sm"
											disabled={busy || p.status === "blocked"}
											onClick={() => void run("preview", plan, [p.id])}
										>
											{t("review")}
										</Button>
									</div>
								))}
							</details>
							{plan.undo.length > 0 && (
								<div className="flex flex-wrap items-center gap-2 border-t pt-2">
									<div className="min-w-0 flex-1 text-muted-foreground text-xs">
										{t("last", { names: plan.undo.join(", ") })}
										{plan.edited.length > 0 && (
											<p>{t("edited", { names: plan.edited.join(", ") })}</p>
										)}
									</div>
									{plan.edited.length > 0 ? (
										<Button
											variant="outline"
											disabled={busy}
											size="sm"
											onClick={() => void run("preview", plan, plan.edited)}
										>
											{t("review")}
										</Button>
									) : (
										<Button
											variant="outline"
											disabled={busy}
											size="sm"
											onClick={() => void run("undo", plan)}
										>
											{t("undo")}
										</Button>
									)}
								</div>
							)}
						</>
					)}
				</div>
			</SettingsGroup>
			<Dialog
				open={!!selected.length}
				onOpenChange={(open) => {
					if (!open && !busy) setSelected([]);
				}}
			>
				<DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle className="break-all">
							{selected.join(", ")}
						</DialogTitle>
						<DialogDescription>
							{conflict ? t("conflict") : t("preview")}
						</DialogDescription>
					</DialogHeader>
					<div className="min-h-0 space-y-3 overflow-auto">
						{plan?.since.map((d) => (
							<div key={d.path}>
								<p className="break-all text-sm">
									{t("since")} · {d.path}
								</p>
								<Patch text={d.update} />
							</div>
						))}
						{plan?.diffs.map((d) => (
							<div className="space-y-1 text-xs" key={d.path}>
								<p className="break-all font-medium">{d.path}</p>
								{d.local && (
									<details>
										<summary>{t("local")}</summary>
										<Patch text={d.local} />
									</details>
								)}
								{d.update && (
									<details open>
										<summary>{t("target")}</summary>
										<Patch text={d.update} />
									</details>
								)}
								{d.merge && (
									<details open>
										<summary>
											{d.conflict ? t("conflict") : t("proposal")}
										</summary>
										<Patch text={d.merge} />
									</details>
								)}
							</div>
						))}
						{!plan?.diffs.length && !plan?.since.length && (
							<p className="text-muted-foreground text-sm">
								{t("status.current")}
							</p>
						)}
					</div>
					{!plan?.readonly && (
						<DialogFooter className="flex-wrap gap-2">
							{item &&
								(["unmanaged", "skipped"].includes(item.status) ||
									(!item.managed && item.status === "current")) && (
									<Button
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={() => void run("manage", plan, selected)}
									>
										{t("manage")}
									</Button>
								)}
							{item && item.status !== "unmanaged" && (
								<Button
									size="sm"
									variant="outline"
									disabled={busy}
									onClick={() => void run("keep", plan, selected)}
								>
									{t("keep")}
								</Button>
							)}
							{item &&
								!["current", "unmanaged", "skipped"].includes(item.status) && (
									<Button
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={() => void run("skip", plan, selected)}
									>
										{t("skip")}
									</Button>
								)}
							{canMerge && (
								<Button
									size="sm"
									disabled={busy}
									onClick={() => void run("merge", plan, selected)}
								>
									{t("merge")}
								</Button>
							)}
							{apply &&
								selected.every((id) =>
									packages.some(
										(p) =>
											p.id === id &&
											["new", "missing", "removed", "update"].includes(
												p.status,
											),
									),
								) && (
									<Button
										size="sm"
										disabled={busy}
										onClick={() => void run("apply", plan, selected)}
									>
										{t("apply")}
									</Button>
								)}
						</DialogFooter>
					)}
				</DialogContent>
			</Dialog>
		</>
	);
}
