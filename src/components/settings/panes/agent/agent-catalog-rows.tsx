import {
	ArrowUpCircle,
	CircleAlert,
	FileCog,
	LoaderCircle,
	Pencil,
	Terminal,
	Trash2,
	X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import {
	type CustomAgentFormDraft,
	ShellCapability,
} from "@/components/settings/panes/agent/agent-custom-form";
import type { UninstallTarget } from "@/components/settings/panes/agent/use-agent-uninstall";
import {
	catalogProbeKey,
	catalogStatusTone,
	customProbeKey,
	isCatalogEntryProbing,
	isCustomAgentProbing,
	ProbingBadge,
	StatusBadge,
	showInstallAcp,
	showInstallAgent,
	showUninstallAgent,
	showUpdateAgent,
} from "@/components/settings/panes/agent-catalog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type { useAgentToolLifecycle } from "@/hooks/use-agent-tool-lifecycle";
import {
	type AgentDescriptor,
	acpStatusLabel,
	type CatalogEntry,
	type CatalogScanResponse,
	isAgentAuthFailure,
} from "@/lib/agent";
import { cn } from "@/lib/core/utils";
import { isTauri } from "@/lib/platform/tauri";
import { isDesktopBundledCliPath } from "@/lib/system/desktop-apps";

type AgentToolLifecycle = ReturnType<typeof useAgentToolLifecycle>;

export function AgentCatalogRows({
	catalog,
	loading,
	probingKeys,
	lifecycle,
	openUninstallDialog,
	onLogin,
	onOpenCli,
	onOpenDshConfig,
	onEditCustom,
}: {
	catalog: CatalogScanResponse | null;
	/** Global scan busy — ProbingBadge inference needs it next to probingKeys. */
	loading: boolean;
	probingKeys: ReadonlySet<string>;
	lifecycle: AgentToolLifecycle;
	openUninstallDialog: (target: UninstallTarget) => void;
	onLogin: (templateId: string) => Promise<boolean>;
	onOpenCli: (templateId: string) => void;
	onOpenDshConfig: () => void;
	onEditCustom: (draft: CustomAgentFormDraft) => Promise<boolean>;
}) {
	const { t } = useTranslation(["settings", "agent", "common"]);
	const entries = catalog?.entries ?? [];
	const customAgents = catalog?.customAgents ?? [];
	// A scan or any in-flight probe marks not-probed rows as "probing".
	const batchActive = loading || probingKeys.size > 0;

	return (
		<>
			{entries.length === 0 && loading ? (
				<div className="flex items-center gap-2 px-3.5 py-4 text-muted-foreground text-xs">
					<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
					{t("agent.scanning")}
				</div>
			) : null}
			{entries.map((entry) => (
				<AgentCatalogEntryRow
					key={entry.templateId}
					entry={entry}
					probing={probingKeys.has(catalogProbeKey(entry.templateId))}
					batchActive={batchActive}
					lifecycle={lifecycle}
					openUninstallDialog={openUninstallDialog}
					onLogin={onLogin}
					onOpenCli={onOpenCli}
					onOpenDshConfig={onOpenDshConfig}
				/>
			))}
			{customAgents.map((agent) => (
				<AgentCustomAgentRow
					key={agent.id}
					agent={agent}
					isDefault={catalog?.defaultId === agent.id}
					probing={probingKeys.has(customProbeKey(agent.id))}
					batchActive={batchActive}
					openUninstallDialog={openUninstallDialog}
					onSubmit={onEditCustom}
				/>
			))}
		</>
	);
}

function AgentCatalogEntryRow({
	entry,
	probing,
	batchActive,
	lifecycle,
	openUninstallDialog,
	onLogin,
	onOpenCli,
	onOpenDshConfig,
}: {
	entry: CatalogEntry;
	probing: boolean;
	batchActive: boolean;
	lifecycle: AgentToolLifecycle;
	openUninstallDialog: (target: UninstallTarget) => void;
	onLogin: (templateId: string) => Promise<boolean>;
	onOpenCli: (templateId: string) => void;
	onOpenDshConfig: () => void;
}) {
	const { t } = useTranslation(["settings", "agent", "common"]);
	const {
		lifecycleBusyIds,
		lifecycleProgress,
		runToolLifecycle,
		cancelToolLifecycle,
	} = lifecycle;
	const installAgent = showInstallAgent(entry);
	const installAcp = showInstallAcp(entry);
	const updateAgent = showUpdateAgent(entry);
	const uninstallAgent = showUninstallAgent(entry);
	const loginAgent =
		entry.acpStatus === "failed" &&
		isAgentAuthFailure(entry.lastProbeError) &&
		Boolean(entry.loginCommand?.trim());
	// Installed host CLI with a user-facing entrypoint → offer it in a terminal.
	const openCli = entry.binaryAvailable && Boolean(entry.cliCommand);
	// Dsh alone keeps its ACP models in a profile apart from its desktop app.
	const openDshConfig = entry.binaryAvailable && entry.templateId === "dsh";
	// Install/ACP-only gaps gate “Use default”; Update/CLI/Uninstall can sit beside it.
	const needsInstall = installAgent || installAcp;
	const hasLifecycleAction =
		needsInstall || updateAgent || uninstallAgent || loginAgent || openCli;
	const notInstalled = !entry.binaryAvailable;
	const rowInstalling = lifecycleBusyIds.has(entry.templateId);
	const rowBusyAction = lifecycleBusyIds.get(entry.templateId);
	const rowLifecycle = lifecycleProgress[entry.templateId];
	const isProbing = isCatalogEntryProbing(entry, probing, batchActive);
	return (
		<div className="flex flex-col gap-2 border-b border-(--hairline) py-2.5 pr-1.5 pl-3.5 last:border-b-0">
			<div className="flex items-center justify-between gap-3">
				<div className="flex min-w-0 flex-1 items-center gap-4">
					<div className="flex w-32 shrink-0 items-center gap-2">
						<AgentLogo template={entry.templateId} />
						<span
							className={cn(
								"min-w-0 truncate font-medium text-sm",
								// Dim label only — never the Install button (looks disabled).
								notInstalled &&
									!hasLifecycleAction &&
									"text-muted-foreground opacity-50",
								notInstalled && hasLifecycleAction && "text-muted-foreground",
							)}
						>
							{entry.name}
						</span>
						{entry.templateId === "zcode" ? (
							<Tooltip>
								<TooltipTrigger asChild>
									<span
										role="img"
										aria-label={t("agent.zcodeDesktopPathHint")}
										className="inline-flex shrink-0 cursor-help text-muted-foreground"
									>
										<CircleAlert className="size-3.5" aria-hidden />
									</span>
								</TooltipTrigger>
								<TooltipContent
									side="bottom"
									align="start"
									className="max-w-sm leading-relaxed"
								>
									{t("agent.zcodeDesktopPathHint")}
								</TooltipContent>
							</Tooltip>
						) : null}
					</div>
					<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
						{entry.isDefault ? (
							<StatusBadge tone="primary">
								{t("agent.badges.default")}
							</StatusBadge>
						) : null}
						{/* Layer 1: Agent host CLI */}
						{entry.binaryAvailable ? (
							<StatusBadge tone="ok" title={entry.resolvedPath ?? undefined}>
								{t("agent.badges.agentInstalled")}
							</StatusBadge>
						) : (
							<StatusBadge tone="muted">
								{t("agent.badges.agentMissing")}
							</StatusBadge>
						)}
						{/* Layer 2: ACP entrypoint / probe */}
						{entry.acpBundled ? (
							<>
								<span
									aria-hidden
									className="text-caption text-muted-foreground/40"
								>
									·
								</span>
								<StatusBadge
									// Provenance, not status: the bundled tier exists in app
									// resources and only serves when PATH has no adapter.
									tone="muted"
									title={t("agent.badges.acpBundledTitle", {
										version: entry.acpBundledVersion ?? "—",
									})}
								>
									{t("agent.badges.acpBundled")}
								</StatusBadge>
							</>
						) : null}
						{entry.binaryAvailable &&
						isDesktopBundledCliPath(entry.resolvedPath) ? (
							<>
								<span
									aria-hidden
									className="text-caption text-muted-foreground/40"
								>
									·
								</span>
								<StatusBadge
									tone="muted"
									title={t("agent.badges.desktopBundledTitle", {
										path: entry.resolvedPath,
									})}
								>
									{t("agent.badges.desktopBundled")}
								</StatusBadge>
							</>
						) : null}
						<span aria-hidden className="text-caption text-muted-foreground/40">
							·
						</span>
						{!entry.acpCommandAvailable ? (
							<StatusBadge
								tone={entry.binaryAvailable ? "warn" : "muted"}
								title={entry.lastProbeError ?? entry.installHint ?? undefined}
							>
								{entry.acpBundled && entry.binaryAvailable
									? t("agent.badges.acpNodeBlocker")
									: t("agent.badges.acpMissing")}
							</StatusBadge>
						) : isProbing ? (
							<ProbingBadge label={t("agent.probing")} />
						) : (
							<StatusBadge
								tone={catalogStatusTone(entry.acpStatus, entry.lastProbeError)}
								title={entry.lastProbeError ?? entry.acpAgentName ?? undefined}
							>
								{acpStatusLabel(entry.acpStatus, entry.lastProbeError)}
							</StatusBadge>
						)}
					</div>
				</div>
				{/* Fixed action slot so icon-only rows align with “Use default” */}
				<div
					className={cn(
						"flex h-7 shrink-0 items-center justify-center gap-1",
						hasLifecycleAction ? "min-w-0" : "w-8",
					)}
				>
					{installAgent ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="h-7 gap-1 px-2 text-xs"
							aria-label={t("agent.installAgentAria", {
								name: entry.name,
							})}
							title={t("agent.installAgentTitle")}
							// Do not gate on global `busy` (catalog scan/ACP probe of
							// other agents) — that left Install looking dead for minutes.
							disabled={rowInstalling || !isTauri()}
							onClick={() => void runToolLifecycle(entry, "install")}
						>
							{rowBusyAction === "install" ? (
								<LoaderCircle className="size-3 animate-spin" />
							) : (
								<Terminal className="size-3" />
							)}
							{t("agent.installAgent")}
						</Button>
					) : null}
					{installAcp ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="h-7 gap-1 px-2 text-xs"
							aria-label={t("agent.installAdapterAria", {
								name: entry.name,
							})}
							title={t("agent.installAdapterTitle")}
							disabled={rowInstalling || !isTauri()}
							onClick={() => void runToolLifecycle(entry, "install")}
						>
							{rowBusyAction === "install" ? (
								<LoaderCircle className="size-3 animate-spin" />
							) : (
								<Terminal className="size-3" />
							)}
							{t("agent.installAdapter")}
						</Button>
					) : null}
					{loginAgent ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className="h-7 gap-1 px-2 text-xs"
							aria-label={t("agent.loginAgentAria", {
								name: entry.name,
							})}
							title={t("agent.loginAgentTitle", {
								command: entry.loginCommand,
							})}
							disabled={rowInstalling || !isTauri()}
							onClick={() => void onLogin(entry.templateId)}
						>
							<Terminal className="size-3" />
							{t("agent.loginAgent")}
						</Button>
					) : null}
					{updateAgent ? (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className="h-7 gap-1 px-2 text-xs"
							aria-label={t("agent.updateAgentAria", {
								name: entry.name,
							})}
							title={t("agent.updateAgentTitle")}
							disabled={rowInstalling || !isTauri()}
							onClick={() => void runToolLifecycle(entry, "update")}
						>
							{rowBusyAction === "update" ? (
								<LoaderCircle className="size-3 animate-spin" />
							) : (
								<ArrowUpCircle className="size-3" />
							)}
							{t("agent.updateAgent")}
						</Button>
					) : null}
					{openDshConfig ? (
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={t("agent.openDshConfigTitle")}
							title={t("agent.openDshConfigTitle")}
							disabled={rowInstalling || !isTauri()}
							onClick={onOpenDshConfig}
						>
							<FileCog className="size-3.5" aria-hidden />
						</Button>
					) : null}
					{openCli ? (
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={t("agent.openCliAria", { name: entry.name })}
							title={t("agent.openCliTitle", {
								command: entry.cliCommand ?? entry.command,
							})}
							disabled={rowInstalling || !isTauri()}
							onClick={() => onOpenCli(entry.templateId)}
						>
							<Terminal className="size-3.5" aria-hidden />
						</Button>
					) : null}
					{uninstallAgent ? (
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={t("agent.uninstallAgentAria", {
								name: entry.name,
							})}
							title={t("agent.uninstallAgentTitle")}
							disabled={rowInstalling || !isTauri()}
							onClick={() =>
								openUninstallDialog({
									kind: "catalog",
									entry,
									info: null,
								})
							}
						>
							{rowBusyAction === "uninstall" ? (
								<LoaderCircle
									className="size-3.5 animate-spin text-destructive-ink"
									aria-hidden
								/>
							) : (
								<Trash2 className="size-3.5 text-destructive-ink" aria-hidden />
							)}
						</Button>
					) : null}
				</div>
			</div>
			{rowLifecycle ? (
				<div className="grid grid-cols-[8rem_minmax(0,1fr)_2.5rem_1.5rem] items-center gap-3 pr-2">
					<span className="truncate text-caption text-muted-foreground">
						{rowLifecycle.detail}
					</span>
					<Progress value={rowLifecycle.progress ?? 0} className="h-1" />
					<span className="text-right font-mono text-caption text-muted-foreground tabular-nums">
						{rowLifecycle.progress == null
							? ""
							: `${Math.round(rowLifecycle.progress)}%`}
					</span>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={t("common:cancel")}
						title={t("common:cancel")}
						onClick={() => cancelToolLifecycle(entry.templateId)}
					>
						<X className="size-3.5" aria-hidden />
					</Button>
				</div>
			) : null}
		</div>
	);
}

function AgentCustomAgentRow({
	agent,
	isDefault,
	probing,
	batchActive,
	openUninstallDialog,
	onSubmit,
}: {
	agent: AgentDescriptor;
	isDefault: boolean;
	probing: boolean;
	batchActive: boolean;
	openUninstallDialog: (target: UninstallTarget) => void;
	onSubmit: (draft: CustomAgentFormDraft) => Promise<boolean>;
}) {
	const { t } = useTranslation(["settings", "agent", "common"]);
	const isProbing = isCustomAgentProbing(agent, probing, batchActive);
	const [editing, setEditing] = useState(false);
	const [formName, setFormName] = useState(agent.name);
	const [formCommand, setFormCommand] = useState(agent.command);
	const [formArgs, setFormArgs] = useState(agent.args.join(" "));
	const [supportsShell, setSupportsShell] = useState(
		Boolean(agent.supportsShell),
	);

	const resetForm = () => {
		setFormName(agent.name);
		setFormCommand(agent.command);
		setFormArgs(agent.args.join(" "));
		setSupportsShell(Boolean(agent.supportsShell));
	};

	const onCancel = () => {
		resetForm();
		setEditing(false);
	};

	const onSave = async () => {
		const done = await onSubmit({
			id: agent.id,
			supportsShell,
			env: agent.env,
			name: formName,
			command: formCommand,
			args: formArgs,
		});
		if (done) {
			setEditing(false);
		}
	};

	return (
		<div className="border-b border-(--hairline) last:border-b-0">
			<div className="flex items-center justify-between gap-3 py-2.5 pr-1.5 pl-3.5">
				<div className="flex min-w-0 flex-1 items-center gap-4">
					<div className="flex w-32 shrink-0 items-center gap-2">
						<AgentLogo template={agent.template} />
						<span className="min-w-0 truncate font-medium text-sm">
							{agent.name}
						</span>
					</div>
					<div className="flex min-w-0 flex-wrap items-center gap-1.5">
						{isDefault ? (
							<StatusBadge tone="primary">
								{t("agent.badges.default")}
							</StatusBadge>
						) : null}
						{isProbing ? (
							<ProbingBadge label={t("agent.probing")} />
						) : agent.lastProbeOk === true ? (
							<StatusBadge tone="ok">{t("agent:acpStatus.ready")}</StatusBadge>
						) : agent.lastProbeOk === false ? (
							<StatusBadge
								tone={isAgentAuthFailure(agent.lastProbeError) ? "warn" : "err"}
								title={agent.lastProbeError ?? undefined}
							>
								{isAgentAuthFailure(agent.lastProbeError)
									? t("agent:acpStatus.notLoggedIn")
									: t("agent:acpStatus.failed")}
							</StatusBadge>
						) : agent.available ? (
							<ProbingBadge label={t("agent.probing")} />
						) : (
							<StatusBadge tone="muted">
								{t("agent:acpStatus.notInstalled")}
							</StatusBadge>
						)}
					</div>
				</div>
				<div className="flex h-7 w-20 shrink-0 items-center justify-center gap-1">
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={editing ? t("common:cancel") : t("common:edit")}
						title={editing ? t("common:cancel") : t("common:edit")}
						disabled={!isTauri()}
						onClick={() => {
							if (editing) {
								onCancel();
							} else {
								resetForm();
								setEditing(true);
							}
						}}
					>
						<Pencil className="size-3.5" aria-hidden />
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={t("common:remove")}
						title={t("common:remove")}
						disabled={!isTauri()}
						onClick={() =>
							openUninstallDialog({
								kind: "custom",
								id: agent.id,
								name: agent.name,
								template: agent.template,
							})
						}
					>
						<Trash2 className="size-3.5 text-destructive-ink" aria-hidden />
					</Button>
				</div>
			</div>
			{editing ? (
				<div className="space-y-2.5 px-3.5 pb-3">
					<p className="text-muted-foreground text-xs leading-relaxed">
						{t("agent.form.hint")}
					</p>
					<div className="space-y-1">
						<Label className="font-normal text-sm">
							{t("agent.form.name")}
						</Label>
						<Input
							value={formName}
							onChange={(e) => setFormName(e.target.value)}
							spellCheck={false}
						/>
					</div>
					<div className="space-y-1">
						<Label className="font-normal text-sm">
							{t("agent.form.command")}
						</Label>
						<Input
							value={formCommand}
							onChange={(e) => setFormCommand(e.target.value)}
							spellCheck={false}
							autoComplete="off"
						/>
					</div>
					<div className="space-y-1">
						<Label className="font-normal text-sm">
							{t("agent.form.args")}
						</Label>
						<Input
							value={formArgs}
							onChange={(e) => setFormArgs(e.target.value)}
							spellCheck={false}
							autoComplete="off"
						/>
					</div>
					<ShellCapability value={supportsShell} onChange={setSupportsShell} />
					<div className="flex justify-end gap-1.5 pt-1">
						<Button type="button" variant="ghost" size="sm" onClick={onCancel}>
							{t("common:cancel")}
						</Button>
						<Button
							type="button"
							size="sm"
							disabled={!formCommand.trim()}
							onClick={() => void onSave()}
						>
							{t("common:save")}
						</Button>
					</div>
				</div>
			) : null}
		</div>
	);
}

/** Remote catalog row: guided terminal ACP install only (no silent host install). */
export function RemoteAgentCatalogRow({
	entry,
	hostLabel,
	probing,
	batchActive,
	busy,
	onInstall,
}: {
	entry: CatalogEntry;
	/** SSH host label for the install-command tooltip. */
	hostLabel: string;
	probing: boolean;
	batchActive: boolean;
	busy: boolean;
	onInstall: (entry: CatalogEntry) => void;
}) {
	const { t } = useTranslation(["settings", "agent", "common"]);
	const installAcp = Boolean(entry.offerInstall);
	const notInstalled = !entry.binaryAvailable;
	const isProbing = isCatalogEntryProbing(entry, probing, batchActive);
	return (
		<div className="flex items-center justify-between gap-3 border-b border-(--hairline) py-2.5 pr-1.5 pl-3.5 last:border-b-0">
			<div className="flex min-w-0 flex-1 items-center gap-4">
				<div className="flex w-32 shrink-0 items-center gap-2">
					<AgentLogo template={entry.templateId} />
					<span
						className={cn(
							"min-w-0 truncate font-medium text-sm",
							notInstalled && "text-muted-foreground",
							notInstalled && !installAcp && "opacity-50",
						)}
						title={entry.lastProbeError || entry.description || entry.name}
					>
						{entry.name}
					</span>
				</div>
				<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
					{entry.binaryAvailable ? (
						<StatusBadge tone="ok" title={entry.resolvedPath ?? undefined}>
							{t("agent.badges.agentInstalled")}
						</StatusBadge>
					) : (
						<StatusBadge tone="muted">
							{t("agent.badges.agentMissing")}
						</StatusBadge>
					)}
					<span aria-hidden className="text-caption text-muted-foreground/40">
						·
					</span>
					{!entry.acpCommandAvailable ? (
						<StatusBadge
							tone={entry.binaryAvailable ? "warn" : "muted"}
							title={entry.lastProbeError ?? undefined}
						>
							{entry.acpBundled && entry.binaryAvailable
								? t("agent.badges.acpNodeBlocker")
								: t("agent.badges.acpMissing")}
						</StatusBadge>
					) : isProbing ? (
						<ProbingBadge label={t("agent.probing")} />
					) : (
						<StatusBadge
							tone={catalogStatusTone(entry.acpStatus, entry.lastProbeError)}
							title={entry.lastProbeError ?? entry.acpAgentName ?? undefined}
						>
							{acpStatusLabel(entry.acpStatus, entry.lastProbeError)}
						</StatusBadge>
					)}
				</div>
			</div>
			<div
				className={cn(
					"flex h-7 shrink-0 items-center justify-center gap-1",
					installAcp ? "min-w-0" : "w-8",
				)}
			>
				{installAcp ? (
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="h-7 gap-1 px-2 text-xs"
						aria-label={t("agent.remote.installAdapterAria", {
							name: entry.name,
						})}
						title={
							entry.installCommand
								? t("agent.remote.installAdapterTitle", {
										command: entry.installCommand,
										host: hostLabel,
									})
								: t("agent.installAdapter")
						}
						disabled={busy || !isTauri()}
						onClick={() => onInstall(entry)}
					>
						<Terminal className="size-3" />
						{t("agent.installAdapter")}
					</Button>
				) : null}
			</div>
		</div>
	);
}
