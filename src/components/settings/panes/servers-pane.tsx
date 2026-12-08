/**
 * Servers / Compute Machines pane: configure local and pure-SSH compute targets
 * (machine aliases, tags, dataset paths, default workdir, env activation, notes,
 * color badge) and probe live GPU/CPU/memory/disk capacity. No remote daemon
 * installation is required.
 */

import {
	ChevronDown,
	ChevronRight,
	Pencil,
	Plus,
	RefreshCw,
	Server,
	Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { NodeSnapshotCard } from "@/components/experiments/node-snapshot";
import {
	PageTitle,
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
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
import { errorText } from "@/lib/core/error";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import { isTauri } from "@/lib/core/tauri";
import { cn } from "@/lib/core/utils";
import { type LabMachine, useLabStore } from "@/lib/experiments/lab-store";
import {
	remoteSshConfigHosts,
	type SshConfigHost,
} from "@/lib/vault/remote/remote-vault";

const MACHINE_COLORS = [
	"#64748b",
	"#8b5cf6",
	"#10b981",
	"#3b82f6",
	"#f59e0b",
	"#ec4899",
];

function splitCommaList(raw: string): string[] {
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

function MachineDialog({
	open,
	onOpenChange,
	initial,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	initial: Partial<LabMachine> | null;
}) {
	const { t } = useTranslation("settings");
	const saveMachine = useLabStore((s) => s.saveMachine);

	const editing = Boolean(initial?.id);
	const isLocal = initial?.id === "local" || initial?.kind === "local";

	const [id, setId] = useState(initial?.id ?? "");
	const [label, setLabel] = useState(initial?.label ?? "");
	const [sshHost, setSshHost] = useState(initial?.sshHost ?? "");
	const [port, setPort] = useState(initial?.port ? String(initial.port) : "");
	const [identityFile, setIdentityFile] = useState(initial?.identityFile ?? "");
	const [proxyJump, setProxyJump] = useState(initial?.proxyJump ?? "");
	const [tags, setTags] = useState((initial?.tags ?? []).join(", "));
	const [datasets, setDatasets] = useState(
		(initial?.datasets ?? []).join(", "),
	);
	const [defaultWorkdir, setDefaultWorkdir] = useState(
		initial?.defaultWorkdir ?? "",
	);
	const [envCmd, setEnvCmd] = useState(initial?.envCmd ?? "");
	const [note, setNote] = useState(initial?.note ?? "");
	const [color, setColor] = useState(initial?.color ?? MACHINE_COLORS[1]);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		if (!open) return;
		setId(initial?.id ?? "");
		setLabel(initial?.label ?? "");
		setSshHost(initial?.sshHost ?? "");
		setPort(initial?.port ? String(initial.port) : "");
		setIdentityFile(initial?.identityFile ?? "");
		setProxyJump(initial?.proxyJump ?? "");
		setTags((initial?.tags ?? []).join(", "));
		setDatasets((initial?.datasets ?? []).join(", "));
		setDefaultWorkdir(initial?.defaultWorkdir ?? "");
		setEnvCmd(initial?.envCmd ?? "");
		setNote(initial?.note ?? "");
		setColor(initial?.color ?? MACHINE_COLORS[1]);
	}, [open, initial]);

	const save = async () => {
		const trimmedId = id.trim().toLowerCase();
		if (!trimmedId) return;
		setSaving(true);
		try {
			await saveMachine({
				id: trimmedId,
				label: label.trim() || null,
				kind: isLocal ? "local" : "ssh",
				sshHost: isLocal ? null : sshHost.trim() || null,
				port: port.trim() ? Number(port) : null,
				identityFile: identityFile.trim() || null,
				proxyJump: proxyJump.trim() || null,
				tags: splitCommaList(tags),
				datasets: splitCommaList(datasets),
				defaultWorkdir: defaultWorkdir.trim() || null,
				envCmd: envCmd.trim() || null,
				note: note.trim() || null,
				color,
				hardware: initial?.hardware ?? null,
			});
			onOpenChange(false);
			notifySuccess(t("servers.machines.saved"));
		} catch (err) {
			notifyError(errorText(err));
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-lg">
				<DialogHeader>
					<DialogTitle>
						{editing ? t("servers.machines.edit") : t("servers.add.title")}
					</DialogTitle>
				</DialogHeader>

				<div className="flex flex-col gap-3 text-xs">
					<div className="grid grid-cols-2 gap-2">
						<div className="flex flex-col gap-1">
							<Label>{t("servers.machines.id")}</Label>
							<Input
								value={id}
								onChange={(e) => setId(e.target.value)}
								disabled={editing}
								placeholder="a100-prod"
							/>
						</div>
						<div className="flex flex-col gap-1">
							<Label>{t("servers.machines.label")}</Label>
							<Input
								value={label}
								onChange={(e) => setLabel(e.target.value)}
								placeholder="Lab 4x A100"
							/>
						</div>
					</div>

					{!isLocal ? (
						<>
							<div className="grid grid-cols-3 gap-2">
								<div className="col-span-2 flex flex-col gap-1">
									<Label>{t("servers.machines.sshHost")}</Label>
									<Input
										value={sshHost}
										onChange={(e) => setSshHost(e.target.value)}
										placeholder={t("servers.ssh.hostPlaceholder")}
									/>
								</div>
								<div className="flex flex-col gap-1">
									<Label>{t("servers.ssh.port")}</Label>
									<Input
										type="number"
										value={port}
										onChange={(e) => setPort(e.target.value)}
										placeholder="22"
									/>
								</div>
							</div>

							<div className="grid grid-cols-2 gap-2">
								<div className="flex flex-col gap-1">
									<Label>{t("servers.ssh.identity")}</Label>
									<Input
										value={identityFile}
										onChange={(e) => setIdentityFile(e.target.value)}
										placeholder="~/.ssh/id_ed25519"
									/>
								</div>
								<div className="flex flex-col gap-1">
									<Label>{t("servers.ssh.jump")}</Label>
									<Input
										value={proxyJump}
										onChange={(e) => setProxyJump(e.target.value)}
										placeholder="bastion"
									/>
								</div>
							</div>
						</>
					) : null}

					<div className="grid grid-cols-2 gap-2">
						<div className="flex flex-col gap-1">
							<Label>{t("servers.machines.defaultWorkdir")}</Label>
							<Input
								value={defaultWorkdir}
								onChange={(e) => setDefaultWorkdir(e.target.value)}
								placeholder="~/projects/model"
							/>
						</div>
						<div className="flex flex-col gap-1">
							<Label>{t("servers.machines.envCmd")}</Label>
							<Input
								value={envCmd}
								onChange={(e) => setEnvCmd(e.target.value)}
								placeholder="conda activate pt25"
							/>
						</div>
					</div>

					<div className="grid grid-cols-2 gap-2">
						<div className="flex flex-col gap-1">
							<Label>{t("servers.machines.tags")}</Label>
							<Input
								value={tags}
								onChange={(e) => setTags(e.target.value)}
								placeholder="a100-80g, training"
							/>
						</div>
						<div className="flex flex-col gap-1">
							<Label>{t("servers.machines.datasets")}</Label>
							<Input
								value={datasets}
								onChange={(e) => setDatasets(e.target.value)}
								placeholder="/data/imagenet, /data/coco"
							/>
						</div>
					</div>

					<div className="flex flex-col gap-1">
						<Label>{t("servers.machines.note")}</Label>
						<Textarea
							rows={2}
							value={note}
							onChange={(e) => setNote(e.target.value)}
							placeholder={t("servers.machines.notePlaceholder")}
						/>
					</div>

					<div className="flex items-center gap-2">
						<Label>{t("servers.machines.color")}</Label>
						<div className="flex items-center gap-1.5">
							{MACHINE_COLORS.map((c) => (
								<button
									key={c}
									type="button"
									onClick={() => setColor(c)}
									className={cn(
										"size-5 rounded-full border-2 transition-transform",
										color === c
											? "scale-110 border-foreground"
											: "border-transparent",
									)}
									style={{ background: c }}
									aria-label={c}
								/>
							))}
						</div>
					</div>
				</div>

				<DialogFooter>
					<Button
						variant="outline"
						onClick={() => onOpenChange(false)}
						disabled={saving}
					>
						{t("servers.machines.cancel")}
					</Button>
					<Button
						onClick={() => void save()}
						disabled={saving || !id.trim() || (!isLocal && !sshHost.trim())}
					>
						{t("servers.machines.save")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function ServersPane() {
	const { t } = useTranslation("settings");
	const machines = useLabStore((s) => s.machines);
	const probesById = useLabStore((s) => s.probesById);
	const probingIds = useLabStore((s) => s.probingIds);
	const loadMachines = useLabStore((s) => s.loadMachines);
	const probeMachine = useLabStore((s) => s.probeMachine);
	const probeAllMachines = useLabStore((s) => s.probeAllMachines);
	const removeMachine = useLabStore((s) => s.removeMachine);

	const [sshHosts, setSshHosts] = useState<SshConfigHost[]>([]);
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [dialogInitial, setDialogInitial] =
		useState<Partial<LabMachine> | null>(null);

	const refresh = useCallback(async () => {
		if (!isTauri()) return;
		try {
			await loadMachines(null);
			const hosts = await remoteSshConfigHosts().catch(() => []);
			setSshHosts(hosts);
		} catch (err) {
			notifyError(errorText(err));
		}
	}, [loadMachines]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const openAdd = (prefill: Partial<LabMachine> | null = null) => {
		setDialogInitial(prefill);
		setDialogOpen(true);
	};

	const anyProbing = Object.keys(probingIds).length > 0;

	return (
		<div className="flex flex-col gap-6">
			<div>
				<PageTitle
					title={t("servers.title")}
					className="mb-1"
					actions={
						<div className="flex items-center gap-2">
							<Button
								variant="outline"
								size="sm"
								disabled={anyProbing}
								onClick={() => void probeAllMachines(null)}
							>
								<RefreshCw
									className={cn(
										"mr-1.5 size-3.5",
										anyProbing && "animate-spin",
									)}
								/>
								{t("servers.refresh")}
							</Button>
							<Button size="sm" onClick={() => openAdd(null)}>
								<Plus className="mr-1.5 size-3.5" />
								{t("servers.add.title")}
							</Button>
						</div>
					}
				/>
				<p className="text-xs text-muted-foreground">{t("servers.hint")}</p>
			</div>

			<div>
				<SettingsSectionLabel>{t("servers.nodes.title")}</SettingsSectionLabel>
				<SettingsGroup>
					{machines.map((m) => {
						const probe = probesById[m.id];
						const isProbing = Boolean(probingIds[m.id]);
						const isExpanded = expandedId === m.id;
						const subtitle = [
							m.kind === "local" ? t("servers.machines.local") : m.sshHost,
							m.hardware,
							m.tags.length ? m.tags.join(", ") : null,
						]
							.filter(Boolean)
							.join(" · ");

						return (
							<div key={m.id} className="border-b last:border-b-0">
								<SettingsRow
									label={
										<span className="inline-flex items-center gap-2">
											<span
												className="inline-block size-2.5 rounded-full"
												style={{ background: m.color ?? "#64748b" }}
											/>
											<span className="font-mono">{m.id}</span>
											{m.label ? (
												<span className="font-normal text-muted-foreground">
													({m.label})
												</span>
											) : null}
										</span>
									}
									description={subtitle || undefined}
								>
									<div className="flex items-center gap-1">
										<Button
											variant="ghost"
											size="sm"
											disabled={isProbing}
											onClick={() => {
												setExpandedId(m.id);
												void probeMachine(m.id, null).catch((e) =>
													notifyError(errorText(e)),
												);
											}}
										>
											<RefreshCw
												className={cn(
													"mr-1 size-3.5",
													isProbing && "animate-spin",
												)}
											/>
											{t("servers.probe.run")}
										</Button>
										<Button
											variant="ghost"
											size="icon"
											className="size-8"
											onClick={() => openAdd(m)}
											aria-label={t("servers.machines.edit")}
										>
											<Pencil className="size-3.5" />
										</Button>
										{m.id !== "local" ? (
											<Button
												variant="ghost"
												size="icon"
												className="size-8 text-muted-foreground hover:text-destructive"
												onClick={() =>
													void removeMachine(m.id).catch((e) =>
														notifyError(errorText(e)),
													)
												}
												aria-label={t("servers.nodes.remove")}
											>
												<Trash2 className="size-3.5" />
											</Button>
										) : null}
										{probe ? (
											<Button
												variant="ghost"
												size="icon"
												className="size-8"
												onClick={() => setExpandedId(isExpanded ? null : m.id)}
											>
												{isExpanded ? (
													<ChevronDown className="size-4" />
												) : (
													<ChevronRight className="size-4" />
												)}
											</Button>
										) : null}
									</div>
								</SettingsRow>

								{m.note || m.datasets.length > 0 ? (
									<div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 pb-2.5 text-xs text-muted-foreground">
										{m.datasets.length > 0 ? (
											<span>
												{t("servers.machines.datasets")}:{" "}
												<code className="text-foreground">
													{m.datasets.join(", ")}
												</code>
											</span>
										) : null}
										{m.note ? <span>{m.note}</span> : null}
									</div>
								) : null}

								{isExpanded && probe ? (
									<div className="bg-muted/20 px-4 py-3">
										<NodeSnapshotCard snapshot={probe} />
									</div>
								) : null}
							</div>
						);
					})}
				</SettingsGroup>
			</div>

			<div>
				<SettingsSectionLabel>{t("servers.hosts.title")}</SettingsSectionLabel>
				<SettingsGroup>
					{sshHosts.length === 0 ? (
						<div className="px-4 py-3 text-xs text-muted-foreground">
							{t("servers.hosts.empty")}
						</div>
					) : (
						sshHosts.map((h) => {
							const alreadyAdded = machines.some(
								(m) => m.sshHost === h.alias || m.id === h.alias,
							);
							return (
								<SettingsRow
									key={h.alias}
									label={
										<span className="inline-flex items-center gap-2 font-mono">
											<Server className="size-3.5 text-muted-foreground" />
											{h.alias}
										</span>
									}
									description={[h.user, h.hostname, h.port]
										.filter(Boolean)
										.join(" · ")}
								>
									<Button
										variant="outline"
										size="sm"
										disabled={alreadyAdded}
										onClick={() =>
											openAdd({
												id: h.alias
													.toLowerCase()
													.replace(/[^a-z0-9_-]/g, "-")
													.slice(0, 32),
												kind: "ssh",
												sshHost: h.alias,
												port: h.port ?? null,
												color: MACHINE_COLORS[2],
											})
										}
									>
										{alreadyAdded
											? t("servers.machines.added")
											: t("servers.machines.import")}
									</Button>
								</SettingsRow>
							);
						})
					)}
				</SettingsGroup>
			</div>

			<MachineDialog
				open={dialogOpen}
				onOpenChange={setDialogOpen}
				initial={dialogInitial}
			/>
		</div>
	);
}
