import {
	ChevronRight,
	FileText,
	Folder,
	Package,
	RefreshCw,
	Undo2,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	HelpLabel,
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Switch } from "@/components/ui/switch";
import type {
	InstructionAction,
	InstructionPackage,
	InstructionPlan,
} from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { basenameOf, displayPath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { notifyError, notifySuccess } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { instructionGroups, vaultInstructions } from "@/lib/vault/instructions";
import { InstructionPreview } from "./instruction-preview";

function packageVersion({ current, version }: InstructionPackage) {
	if (version == null) return current == null ? null : `v${current}`;
	if (current == null || current === version) return `v${version}`;
	return `v${current} → v${version}`;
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
	const [pending, setPending] = useState<InstructionAction>();
	const busy = pending != null;
	const [selected, setSelected] = useState<string[]>([]);
	const previewTrigger = useRef<HTMLButtonElement>(null);
	const refreshButton = useRef<HTMLButtonElement>(null);
	const seq = useRef(0);
	const switchId = useId();
	const run = useCallback(
		async (
			action: InstructionAction,
			current?: InstructionPlan,
			ids: string[] = [],
		) => {
			const n = ++seq.current;
			setPending(action);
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
				if (n === seq.current) setPending(undefined);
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

	function preview(trigger: HTMLButtonElement, ids: string[]) {
		previewTrigger.current = trigger;
		void run("preview", plan, ids);
	}

	const groups = instructionGroups(plan?.packages ?? []);
	const refresh = (
		<Button
			ref={refreshButton}
			size="icon-sm"
			variant="ghost"
			title={t("refresh")}
			aria-label={t("refresh")}
			disabled={busy}
			onClick={() => void run("inspect")}
		>
			<RefreshCw
				className={cn(
					"size-3.5 text-muted-foreground",
					pending === "inspect" && "motion-safe:animate-spin",
				)}
			/>
		</Button>
	);
	return (
		<>
			<SettingsSectionLabel className="mt-4 flex items-center justify-between gap-3 normal-case">
				<span className="shrink-0">{t("title")}</span>
				<span
					className="flex min-w-0 items-center gap-1.5 font-normal"
					title={label ?? displayPath(path)}
				>
					<Folder className="size-3.5 shrink-0" />
					<span className="truncate">
						{label ?? (basenameOf(path) || path)}
					</span>
					{plan && (
						<span className="shrink-0">
							· {t("total", { count: plan.packages.length })}
						</span>
					)}
				</span>
			</SettingsSectionLabel>
			<SettingsGroup>
				<div aria-busy={busy} className="divide-y divide-border/50 text-sm">
					{!groups.length && (
						<div className="flex items-center justify-end px-3.5 py-2">
							{refresh}
						</div>
					)}
					{groups.map(({ status, items }, index) => (
						<Collapsible key={status} data-settings-row="">
							<div className="flex min-h-10 items-center gap-1 px-3.5 py-1">
								<CollapsibleTrigger asChild>
									<Button
										variant="ghost"
										className={cn(
											"group -ml-1.5 h-auto min-h-8 min-w-0 flex-1 justify-start gap-2 whitespace-normal px-1.5 text-left font-normal aria-expanded:bg-transparent aria-expanded:hover:bg-muted",
											status === "update" && "font-medium",
											status === "current" &&
												groups.length > 1 &&
												"text-muted-foreground",
										)}
									>
										<ChevronRight className="size-3.5 text-muted-foreground group-aria-expanded:rotate-90 motion-safe:transition-transform" />
										{t(`status.${status}`, { count: items.length })}
									</Button>
								</CollapsibleTrigger>
								{index === 0 && refresh}
								{status === "update" && (
									<Button
										size="sm"
										disabled={busy}
										onClick={(event) =>
											preview(
												event.currentTarget,
												items.map((p) => p.id),
											)
										}
									>
										{t("reviewUpdates")}
									</Button>
								)}
							</div>
							<CollapsibleContent className="px-1.5 pb-1.5">
								{items.map((pkg) => {
									const Icon = pkg.id.endsWith(".md") ? FileText : Package;
									return (
										<Button
											key={pkg.id}
											variant="ghost"
											className="w-full justify-start gap-2 pl-7.5 pr-2 font-normal"
											title={pkg.id}
											disabled={busy || status === "blocked"}
											onClick={(event) =>
												preview(event.currentTarget, [pkg.id])
											}
										>
											<Icon className="size-3.5 text-muted-foreground" />
											<span className="min-w-0 flex-1 truncate text-left">
												{pkg.id}
											</span>
											<span className="text-muted-foreground text-xs tabular-nums">
												{packageVersion(pkg)}
											</span>
											{status !== "blocked" && (
												<ChevronRight className="size-3.5 text-muted-foreground" />
											)}
										</Button>
									);
								})}
							</CollapsibleContent>
						</Collapsible>
					))}
					{plan &&
						(plan.readonly ? (
							<div className="flex min-h-10 items-center px-3.5 text-muted-foreground">
								<HelpLabel label={t("readonly")} help={t("readonlyHint")} />
							</div>
						) : (
							<SettingsRow
								label={t("auto")}
								htmlFor={switchId}
								className="border-b-0"
							>
								<Switch
									id={switchId}
									disabled={busy}
									checked={plan.automatic}
									onCheckedChange={(v) =>
										void run(v ? "automatic" : "manual", plan)
									}
								/>
							</SettingsRow>
						))}
					{plan && !plan.readonly && plan.undo.length > 0 && (
						<div className="flex min-h-10 items-center justify-between gap-2 px-3.5 py-1.5">
							{plan.edited.length > 0 ? (
								<>
									<HelpLabel
										label={t("edited")}
										help={t("editedHint", { names: plan.edited.join(", ") })}
									/>
									<Button
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={(event) =>
											preview(event.currentTarget, plan.edited)
										}
									>
										{t("review")}
									</Button>
								</>
							) : (
								<Button
									size="sm"
									variant="ghost"
									className="-ml-1.5 gap-2 px-1.5 font-normal text-sm"
									title={t("last", { names: plan.undo.join(", ") })}
									disabled={busy}
									onClick={() => void run("undo", plan)}
								>
									<Undo2 className="size-3.5 text-muted-foreground" />
									{t("undo")}
								</Button>
							)}
						</div>
					)}
				</div>
			</SettingsGroup>
			{plan && selected.length > 0 && (
				<InstructionPreview
					plan={plan}
					selected={selected}
					busy={busy}
					onClose={() => setSelected([])}
					restoreFocus={() => {
						const trigger = previewTrigger.current;
						(trigger?.isConnected ? trigger : refreshButton.current)?.focus({
							preventScroll: true,
						});
					}}
					onAction={(action) => void run(action, plan, selected)}
				/>
			)}
		</>
	);
}
