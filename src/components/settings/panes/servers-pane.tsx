/**
 * Servers pane: SSH hosts, work directories and daemon health for experiment
 * nodes. Attaching happens here without switching the workspace, so the board
 * keeps living in the local vault while nodes run remotely.
 */

import {
	Activity,
	Check,
	ChevronRight,
	ChevronUp,
	CircleAlert,
	Folder,
	LoaderCircle,
	PlugZap,
	Plus,
	RefreshCw,
	Server,
	Trash2,
	Unplug,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { NodeSnapshotCard } from "@/components/experiments/node-snapshot";
import {
	HelpLabel,
	PageTitle,
	SettingsGroup,
	SettingsRow,
	settingsRowClassName,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import type {
	NodeInfo,
	NodeSnapshot,
	NodeTarget,
	RemoteBrowseResult,
	RemoteProbeResult,
} from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import { isTauri } from "@/lib/core/tauri";
import { cn } from "@/lib/core/utils";
import {
	attachNode,
	browseRemote,
	detachNode,
	findAttachedNode,
	forgetNode,
	getSavedNodes,
	installRemoteCli,
	listNodes,
	type NodeState,
	nodeDestination,
	nodeInfo,
	nodeKey,
	nodeSnapshot,
	probeHost,
	rememberNode,
	type SavedNode,
	type SshTarget,
} from "@/lib/vault/remote/nodes";
import {
	remoteSshConfigHosts,
	type SshConfigHost,
} from "@/lib/vault/remote/remote-vault";

type NodeRow = {
	key: string;
	title: string;
	remotePath: string;
	saved?: SavedNode;
	node?: NodeTarget;
	info?: NodeInfo | null;
};

function stateOf(row: NodeRow): NodeState {
	if (row.info) return "online";
	return row.node ? "no-daemon" : "offline";
}

const STATE_DOT: Record<NodeState, string> = {
	online: "bg-emerald-500",
	"no-daemon": "bg-amber-500",
	offline: "bg-muted-foreground/40",
};

function ProbeRow({
	ok,
	label,
	value,
}: {
	ok: boolean;
	label: string;
	value: string;
}) {
	return (
		<span className="flex items-center gap-1.5">
			{ok ? (
				<Check className="size-3.5 shrink-0 text-emerald-500" aria-hidden />
			) : (
				<CircleAlert className="size-3.5 shrink-0 text-amber-500" aria-hidden />
			)}
			<span className="text-muted-foreground">{label}</span>
			<span className="ml-auto max-w-2/3 truncate">{value}</span>
		</span>
	);
}

function AddServerDialog({
	open,
	initialHost,
	manual,
	sshHosts,
	onOpenChange,
	onConnected,
}: {
	open: boolean;
	initialHost: string;
	/** Manual host: show port / key / jump fields. Config alias: config owns them. */
	manual: boolean;
	sshHosts: SshConfigHost[];
	onOpenChange: (open: boolean) => void;
	onConnected: () => void;
}) {
	const { t } = useTranslation(["settings", "app"]);
	const [host, setHost] = useState("");
	const [user, setUser] = useState("");
	const [port, setPort] = useState("");
	const [identityFile, setIdentityFile] = useState("");
	const [proxyJump, setProxyJump] = useState("");
	const [probe, setProbe] = useState<RemoteProbeResult | null>(null);
	const [probing, setProbing] = useState(false);
	const [listing, setListing] = useState<RemoteBrowseResult | null>(null);
	const [path, setPath] = useState<string | null>(null);
	const [connecting, setConnecting] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const buildTarget = useCallback(
		(): SshTarget => ({
			host: host.trim(),
			user: host.includes("@") ? undefined : user.trim() || undefined,
			port: port.trim() ? Number.parseInt(port, 10) || undefined : undefined,
			identityFile: identityFile.trim() || undefined,
			proxyJump: proxyJump.trim() || undefined,
		}),
		[host, user, port, identityFile, proxyJump],
	);

	const inspect = useCallback(async (target: SshTarget) => {
		if (!target.host.trim()) return;
		setProbing(true);
		setError(null);
		try {
			const result = await probeHost(target);
			setProbe(result);
			const dir = await browseRemote(target, result.home || "/");
			setListing(dir);
			setPath(dir.path);
		} catch (e) {
			setProbe(null);
			setListing(null);
			setPath(null);
			setError(errorText(e));
		} finally {
			setProbing(false);
		}
	}, []);

	useEffect(() => {
		if (!open) return;
		setHost(initialHost);
		setUser("");
		setPort("");
		setIdentityFile("");
		setProxyJump("");
		setProbe(null);
		setListing(null);
		setPath(null);
		setError(null);
		if (initialHost.trim()) void inspect({ host: initialHost.trim() });
	}, [open, initialHost, inspect]);

	const navigate = async (target: string) => {
		try {
			const dir = await browseRemote(buildTarget(), target);
			setListing(dir);
			setPath(dir.path);
		} catch (e) {
			notifyError(errorText(e));
		}
	};

	const install = async () => {
		setInstalling(true);
		try {
			const target = buildTarget();
			const version = await installRemoteCli(target);
			notifySuccess(t("servers.probe.installed", { version }));
			await inspect(target);
		} catch (e) {
			notifyError(errorText(e));
		} finally {
			setInstalling(false);
		}
	};

	const connect = async () => {
		if (!path) return;
		setConnecting(true);
		try {
			const entry: SavedNode = { ...buildTarget(), remotePath: path };
			await attachNode(entry);
			rememberNode(entry);
			notifySuccess(t("servers.connected"));
			onConnected();
			onOpenChange(false);
		} catch (e) {
			notifyError(errorText(e));
		} finally {
			setConnecting(false);
		}
	};

	const datalistId = "servers-ssh-hosts";

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-lg">
				<DialogHeader>
					<DialogTitle>
						<HelpLabel
							label={t("servers.add.title")}
							help={t("servers.hint")}
						/>
					</DialogTitle>
				</DialogHeader>
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="servers-host">
							{t("app:vault.remoteHostLabel")}
						</Label>
						<div className="flex gap-2">
							<Input
								id="servers-host"
								value={host}
								list={manual ? datalistId : undefined}
								placeholder={t("app:vault.remoteHostPlaceholder")}
								disabled={!manual}
								autoComplete="off"
								onChange={(event) => setHost(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") void inspect(buildTarget());
								}}
							/>
							<datalist id={datalistId}>
								{sshHosts.map((entry) => (
									<option key={entry.alias} value={entry.alias} />
								))}
							</datalist>
							<Button
								type="button"
								variant="outline"
								disabled={!host.trim() || probing}
								onClick={() => void inspect(buildTarget())}
							>
								{probing ? (
									<LoaderCircle className="size-4 animate-spin" aria-hidden />
								) : null}
								{t("servers.probe.run")}
							</Button>
						</div>
						{manual ? (
							<div className="grid grid-cols-3 gap-2">
								<Input
									value={user}
									placeholder={t("servers.ssh.user")}
									aria-label={t("servers.ssh.user")}
									autoComplete="off"
									onChange={(event) => setUser(event.target.value)}
								/>
								<Input
									value={port}
									placeholder={t("servers.ssh.port")}
									aria-label={t("servers.ssh.port")}
									inputMode="numeric"
									onChange={(event) => setPort(event.target.value)}
								/>
								<Input
									value={identityFile}
									placeholder={t("servers.ssh.identity")}
									aria-label={t("servers.ssh.identity")}
									autoComplete="off"
									onChange={(event) => setIdentityFile(event.target.value)}
								/>
							</div>
						) : null}
						{manual ? (
							<Input
								value={proxyJump}
								placeholder={t("servers.ssh.jump")}
								aria-label={t("servers.ssh.jump")}
								autoComplete="off"
								onChange={(event) => setProxyJump(event.target.value)}
							/>
						) : null}
					</div>

					{error ? <p className="text-destructive text-xs">{error}</p> : null}

					{probe ? (
						<div className="flex flex-col gap-1 rounded-lg border bg-muted/20 p-2.5 text-xs">
							<ProbeRow
								ok
								label={t("servers.probe.ssh")}
								value={`${probe.os} · ${probe.arch}`}
							/>
							{probe.agentero ? (
								<ProbeRow
									ok
									label="agentero"
									value={probe.agenteroVersion ?? probe.agentero}
								/>
							) : (
								<span className="flex items-center gap-1.5">
									<CircleAlert
										className="size-3.5 shrink-0 text-amber-500"
										aria-hidden
									/>
									<span className="text-muted-foreground">agentero</span>
									<span className="ml-auto text-muted-foreground">
										{t("servers.probe.missing")}
									</span>
									<Button
										type="button"
										size="sm"
										variant="outline"
										disabled={installing}
										onClick={() => void install()}
									>
										{installing ? (
											<LoaderCircle
												className="size-3.5 animate-spin"
												aria-hidden
											/>
										) : null}
										{t("servers.probe.install")}
									</Button>
								</span>
							)}
							<ProbeRow
								ok={Boolean(probe.opencode)}
								label="opencode"
								value={probe.opencodeVersion ?? t("servers.probe.missing")}
							/>
							<ProbeRow
								ok={Boolean(probe.gitVersion)}
								label="git"
								value={probe.gitVersion ?? t("servers.probe.missing")}
							/>
						</div>
					) : null}

					{listing ? (
						<div className="flex flex-col gap-1.5">
							<div className="flex items-center gap-1">
								<Button
									type="button"
									variant="ghost"
									size="icon"
									aria-label={t("servers.workdir.up")}
									disabled={!listing.parent || probing}
									onClick={() =>
										listing.parent && void navigate(listing.parent)
									}
								>
									<ChevronUp className="size-4" aria-hidden />
								</Button>
								<span className="min-w-0 flex-1 truncate rounded bg-muted/50 px-2 py-1 font-mono text-xs">
									{listing.path}
								</span>
							</div>
							<div className="max-h-52 overflow-auto rounded-lg border">
								{listing.dirs.length === 0 ? (
									<p className="px-2.5 py-2 text-muted-foreground text-xs">
										{t("servers.workdir.empty")}
									</p>
								) : (
									listing.dirs.map((dir) => (
										<button
											key={dir.path}
											type="button"
											onClick={() => void navigate(dir.path)}
											className="flex w-full items-center gap-2 border-b border-border/40 px-2.5 py-1.5 text-left text-xs last:border-b-0 hover:bg-muted/50"
										>
											<Folder
												className="size-3.5 shrink-0 text-muted-foreground"
												aria-hidden
											/>
											<span className="truncate">{dir.name}</span>
										</button>
									))
								)}
							</div>
							<div className="flex items-center gap-1.5 text-muted-foreground text-xs">
								{listing.isGitRepo ? (
									<span className="rounded bg-muted px-1.5 py-0.5">
										{t("servers.workdir.git")}
									</span>
								) : null}
								{listing.isVault ? (
									<span className="rounded bg-muted px-1.5 py-0.5">
										{t("servers.workdir.vault")}
									</span>
								) : null}
								<span className="truncate">
									{t("servers.workdir.current")}: {path}
								</span>
							</div>
						</div>
					) : null}
				</div>

				<div className="flex justify-end gap-2 pt-1">
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{t("app:vault.remoteCancel")}
					</Button>
					<Button
						disabled={!probe || !path || connecting}
						onClick={() => void connect()}
					>
						{connecting ? (
							<LoaderCircle className="size-4 animate-spin" aria-hidden />
						) : null}
						{t("app:vault.remoteConnect")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}

export function ServersPane() {
	const { t } = useTranslation(["settings", "app"]);
	const [saved, setSaved] = useState<SavedNode[]>(() => getSavedNodes());
	const [nodes, setNodes] = useState<NodeTarget[]>([]);
	const [infos, setInfos] = useState<Record<string, NodeInfo | null>>({});
	const [sshHosts, setSshHosts] = useState<SshConfigHost[]>([]);
	const [wizard, setWizard] = useState<{
		host: string;
		manual: boolean;
	} | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [snapshotFor, setSnapshotFor] = useState<string | null>(null);
	const [snapshot, setSnapshot] = useState<NodeSnapshot | null>(null);
	const [snapshotError, setSnapshotError] = useState<string | null>(null);

	const refresh = useCallback(async () => {
		if (!isTauri()) return;
		setRefreshing(true);
		try {
			const targets = await listNodes();
			setNodes(targets);
			const entries = await Promise.all(
				targets.map(
					async (node) =>
						[node.sessionId, await nodeInfo(node.sessionId)] as const,
				),
			);
			setInfos(Object.fromEntries(entries));
			setSaved(getSavedNodes());
		} finally {
			setRefreshing(false);
		}
	}, []);

	useEffect(() => {
		void refresh();
		if (!isTauri()) return;
		void remoteSshConfigHosts()
			.then(setSshHosts)
			.catch(() => setSshHosts([]));
	}, [refresh]);

	// Poll only while one node's card is expanded; collapse stops the timer.
	useEffect(() => {
		if (!snapshotFor) return;
		let cancelled = false;
		const load = async () => {
			try {
				const next = await nodeSnapshot(snapshotFor);
				if (cancelled) return;
				setSnapshot(next);
				setSnapshotError(null);
			} catch (error) {
				if (!cancelled) setSnapshotError(errorText(error));
			}
		};
		setSnapshot(null);
		setSnapshotError(null);
		void load();
		const timer = window.setInterval(() => void load(), 5000);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [snapshotFor]);

	const rows = useMemo<NodeRow[]>(() => {
		const out: NodeRow[] = [];
		const used = new Set<string>();
		for (const entry of saved) {
			const node = findAttachedNode(nodes, entry);
			if (node) used.add(node.sessionId);
			out.push({
				key: node ? `session:${node.sessionId}` : `saved:${nodeKey(entry)}`,
				title:
					entry.label ||
					(entry.port
						? `${nodeDestination(entry)}:${entry.port}`
						: nodeDestination(entry)),
				remotePath: entry.remotePath,
				saved: entry,
				node,
				info: node ? infos[node.sessionId] : undefined,
			});
		}
		for (const node of nodes) {
			if (used.has(node.sessionId)) continue;
			out.push({
				key: `session:${node.sessionId}`,
				title: node.destination,
				remotePath: node.remotePath,
				node,
				info: infos[node.sessionId],
			});
		}
		return out;
	}, [saved, nodes, infos]);

	const connect = useCallback(
		async (entry: SavedNode, rowKey: string) => {
			setBusy(rowKey);
			try {
				await attachNode(entry);
				setSaved(rememberNode(entry));
				await refresh();
				notifySuccess(t("servers.connected"));
			} catch (error) {
				notifyError(errorText(error));
			} finally {
				setBusy(null);
			}
		},
		[refresh, t],
	);

	const disconnect = useCallback(
		async (sessionId: string, rowKey: string) => {
			setBusy(rowKey);
			try {
				await detachNode(sessionId);
				await refresh();
			} catch (error) {
				notifyError(errorText(error));
			} finally {
				setBusy(null);
			}
		},
		[refresh],
	);

	return (
		<>
			<PageTitle
				title={t("servers.title")}
				actions={
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label={t("servers.refresh")}
						disabled={refreshing}
						onClick={() => void refresh()}
					>
						{refreshing ? (
							<LoaderCircle className="size-4 animate-spin" aria-hidden />
						) : (
							<RefreshCw className="size-4" aria-hidden />
						)}
					</Button>
				}
			/>

			<SettingsGroup>
				<SettingsRow label={t("servers.nodes.title")}>
					<span />
				</SettingsRow>
				{rows.length === 0 ? (
					<SettingsRow label={t("servers.nodes.empty")}>
						<span />
					</SettingsRow>
				) : (
					rows.map((row) => {
						const state = stateOf(row);
						const working = busy === row.key;
						const savedEntry = row.saved;
						const node = row.node;
						const sessionId = node?.sessionId ?? null;
						const expanded = sessionId != null && snapshotFor === sessionId;
						return (
							<Fragment key={row.key}>
								<SettingsRow
									key={row.key}
									label={
										<span className="flex min-w-0 items-center gap-2">
											<Tooltip>
												<TooltipTrigger asChild>
													<span
														role="img"
														aria-label={t(`servers.status.${state}`)}
														className={`size-2 shrink-0 rounded-full ${STATE_DOT[state]}`}
													/>
												</TooltipTrigger>
												<TooltipContent>
													{t(`servers.status.${state}`)}
													{row.info ? ` · v${row.info.version}` : ""}
												</TooltipContent>
											</Tooltip>
											<span className="truncate font-medium">{row.title}</span>
											<span className="truncate text-muted-foreground text-xs">
												{row.remotePath}
											</span>
										</span>
									}
								>
									<span className="flex items-center gap-1">
										{sessionId ? (
											<Tooltip>
												<TooltipTrigger asChild>
													<Button
														type="button"
														variant="ghost"
														size="icon"
														aria-label={t("servers.snapshot.title")}
														aria-pressed={expanded}
														onClick={() =>
															setSnapshotFor(expanded ? null : sessionId)
														}
													>
														<Activity
															className={`size-4 ${expanded ? "text-primary" : ""}`}
															aria-hidden
														/>
													</Button>
												</TooltipTrigger>
												<TooltipContent>
													{t("servers.snapshot.title")}
												</TooltipContent>
											</Tooltip>
										) : null}
										{working ? (
											<LoaderCircle
												className="size-4 animate-spin text-muted-foreground"
												aria-hidden
											/>
										) : node ? (
											<Tooltip>
												<TooltipTrigger asChild>
													<Button
														type="button"
														variant="ghost"
														size="icon"
														aria-label={t("servers.nodes.disconnect")}
														onClick={() =>
															void disconnect(node.sessionId, row.key)
														}
													>
														<Unplug className="size-4" aria-hidden />
													</Button>
												</TooltipTrigger>
												<TooltipContent>
													{t("servers.nodes.disconnect")}
												</TooltipContent>
											</Tooltip>
										) : savedEntry ? (
											<Tooltip>
												<TooltipTrigger asChild>
													<Button
														type="button"
														variant="ghost"
														size="icon"
														aria-label={t("servers.nodes.connect")}
														onClick={() => void connect(savedEntry, row.key)}
													>
														<PlugZap className="size-4" aria-hidden />
													</Button>
												</TooltipTrigger>
												<TooltipContent>
													{t("servers.nodes.connect")}
												</TooltipContent>
											</Tooltip>
										) : null}
										{savedEntry ? (
											<Tooltip>
												<TooltipTrigger asChild>
													<Button
														type="button"
														variant="ghost"
														size="icon"
														aria-label={t("servers.nodes.remove")}
														onClick={() => setSaved(forgetNode(savedEntry))}
													>
														<Trash2 className="size-4" aria-hidden />
													</Button>
												</TooltipTrigger>
												<TooltipContent>
													{t("servers.nodes.remove")}
												</TooltipContent>
											</Tooltip>
										) : null}
									</span>
								</SettingsRow>
								{expanded ? (
									<div className="border-b border-border/50 bg-muted/20 px-4 py-2.5">
										{snapshotError ? (
											<p className="text-destructive text-xs">
												{snapshotError}
											</p>
										) : snapshot ? (
											<NodeSnapshotCard snapshot={snapshot} />
										) : (
											<span className="text-muted-foreground text-xs">…</span>
										)}
									</div>
								) : null}
							</Fragment>
						);
					})
				)}
			</SettingsGroup>

			<SettingsGroup>
				<SettingsRow label={t("servers.hosts.title")}>
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label={t("servers.add.title")}
						title={t("servers.add.title")}
						onClick={() => setWizard({ host: "", manual: true })}
					>
						<Plus className="size-4" aria-hidden />
					</Button>
				</SettingsRow>
				{sshHosts.length === 0 ? (
					<SettingsRow label={t("servers.hosts.empty")}>
						<span />
					</SettingsRow>
				) : (
					sshHosts.map((entry) => (
						<button
							key={entry.alias}
							type="button"
							title={t("servers.hosts.open")}
							onClick={() => setWizard({ host: entry.alias, manual: false })}
							className={cn(
								settingsRowClassName,
								"group w-full cursor-pointer text-left hover:bg-muted/50",
							)}
						>
							<span className="flex min-w-0 items-center gap-2">
								<Server
									className="size-3.5 shrink-0 text-muted-foreground"
									aria-hidden
								/>
								<span className="truncate font-medium text-sm">
									{entry.alias}
								</span>
								<span className="truncate text-muted-foreground text-xs">
									{[entry.user, entry.hostname].filter(Boolean).join("@") ||
										"—"}
									{entry.port ? `:${entry.port}` : ""}
								</span>
							</span>
							<ChevronRight
								className="size-4 shrink-0 text-muted-foreground/50 opacity-0 transition-all group-hover:translate-x-0.5 group-hover:opacity-100 group-focus-visible:opacity-100"
								aria-hidden
							/>
						</button>
					))
				)}
			</SettingsGroup>

			<AddServerDialog
				open={wizard !== null}
				initialHost={wizard?.host ?? ""}
				manual={wizard?.manual ?? true}
				sshHosts={sshHosts}
				onOpenChange={(next) => {
					if (!next) setWizard(null);
				}}
				onConnected={() => void refresh()}
			/>
		</>
	);
}
