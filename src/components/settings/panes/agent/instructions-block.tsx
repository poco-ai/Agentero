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
import { FileTreeDisclosureIcon } from "@/components/sidebar/file-tree/file-tree-primitives";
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

function packageDisplayName(id: string): string {
	return id
		.replace(/^\.agents\/skills\//, "")
		.replace(/^\.agents\//, "")
		.replace(/\/SKILL\.md$/i, "")
		.replace(/\.md$/i, "");
}

function packageVersion({ current, version }: InstructionPackage) {
	if (current != null && version != null) {
		return current === version ? `v${version}` : `v${current} → v${version}`;
	}
	if (version != null) return `v${version}`;
	if (current != null) return `v${current}`;
	return null;
}

function statusDotClass(status: string): string {
	switch (status) {
		case "current":
			return "bg-success";
		case "update":
		case "new":
			return "bg-brand";
		case "modified":
		case "blocked":
		case "missing":
		case "removed":
			return "bg-warning";
		default:
			return "bg-muted-foreground/50";
	}
}

function statusLabelClass(status: string): string {
	switch (status) {
		case "update":
		case "new":
			return "font-medium text-brand-ink";
		case "modified":
		case "blocked":
		case "missing":
		case "removed":
			return "text-warning-ink";
		default:
			return "text-foreground";
	}
}

function InstructionGroupRow({
	status,
	items,
	busy,
	onPreview,
}: {
	status: ReturnType<typeof instructionGroups>[number]["status"];
	items: InstructionPackage[];
	busy: boolean;
	onPreview: (trigger: HTMLButtonElement, ids: string[]) => void;
}) {
	const { t } = useTranslation("settings", { keyPrefix: "agent.instructions" });
	const [open, setOpen] = useState(false);

	return (
		<Collapsible open={open} onOpenChange={setOpen} data-settings-row="">
			<div className="flex min-h-10 items-center gap-2 px-3.5 py-1.5">
				<CollapsibleTrigger asChild>
					<Button
						variant="ghost"
						className="group -ml-1.5 h-auto min-h-8 min-w-0 flex-1 justify-start gap-2 whitespace-normal px-1.5 text-left font-normal text-foreground aria-expanded:bg-transparent aria-expanded:hover:bg-muted"
					>
						<FileTreeDisclosureIcon
							isExpanded={open}
							icon={
								<span
									aria-hidden
									className={cn(
										"size-1.5 rounded-full",
										statusDotClass(status),
									)}
								/>
							}
						/>
						<span className={statusLabelClass(status)}>
							{t(`status.${status}`, { count: items.length })}
						</span>
					</Button>
				</CollapsibleTrigger>
				{status === "update" && (
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={(event) =>
							onPreview(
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
					const versionLabel = packageVersion(pkg);
					return (
						<Button
							key={pkg.id}
							variant="ghost"
							className="w-full justify-start gap-2 pl-8 pr-2 font-normal text-foreground"
							title={pkg.id}
							disabled={busy || status === "blocked"}
							onClick={(event) => onPreview(event.currentTarget, [pkg.id])}
						>
							<Icon
								className="size-3.5 shrink-0 text-muted-foreground"
								aria-hidden
							/>
							<span className="min-w-0 flex-1 truncate text-left">
								{packageDisplayName(pkg.id)}
							</span>
							{versionLabel ? (
								<span className="text-muted-foreground text-xs tabular-nums">
									{versionLabel}
								</span>
							) : null}
							{status !== "blocked" && (
								<ChevronRight
									className="size-3.5 shrink-0 text-muted-foreground"
									aria-hidden
								/>
							)}
						</Button>
					);
				})}
			</CollapsibleContent>
		</Collapsible>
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
	const vaultName = label ?? (basenameOf(path) || path);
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
					"size-3.5",
					pending === "inspect" && "motion-safe:animate-spin",
				)}
				aria-hidden
			/>
		</Button>
	);
	return (
		<>
			<div className="mt-4 mb-1.5 flex items-center justify-between gap-3 px-1">
				<div className="flex min-w-0 items-center gap-2">
					<SettingsSectionLabel className="mb-0 shrink-0 px-0">
						{t("title")}
					</SettingsSectionLabel>
					<span
						className="inline-flex min-w-0 items-center gap-1 text-caption text-muted-foreground"
						title={label ?? displayPath(path)}
					>
						<Folder className="size-3 shrink-0" aria-hidden />
						<span className="truncate">{vaultName}</span>
						{plan && (
							<span className="shrink-0 tabular-nums">
								· {t("total", { count: plan.packages.length })}
							</span>
						)}
					</span>
				</div>
				{refresh}
			</div>
			<SettingsGroup>
				<div aria-busy={busy} className="divide-y divide-(--hairline) text-sm">
					{groups.map(({ status, items }) => (
						<InstructionGroupRow
							key={status}
							status={status}
							items={items}
							busy={busy}
							onPreview={preview}
						/>
					))}
					{plan &&
						(plan.readonly ? (
							<div className="flex min-h-10 items-center px-3.5 text-foreground/85 text-sm">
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
									className="-ml-1.5 gap-2 px-1.5 font-normal text-foreground text-sm"
									title={t("last", { names: plan.undo.join(", ") })}
									disabled={busy}
									onClick={() => void run("undo", plan)}
								>
									<Undo2
										className="size-3.5 text-muted-foreground"
										aria-hidden
									/>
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
