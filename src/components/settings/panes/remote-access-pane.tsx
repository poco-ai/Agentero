import {
	Copy,
	LoaderCircle,
	Power,
	ShieldCheck,
	Smartphone,
	Trash2,
	ZoomIn,
} from "lucide-react";
import QRCode from "qrcode";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	PageTitle,
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { StatusDot } from "@/components/settings/status-dot";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	type BridgeDevice,
	type BridgeStatus,
	bridgeDevices,
	bridgeHostStatus,
	bridgeOffer,
	bridgeRespondToPairing,
	bridgeRevokeDevice,
	bridgeStart,
	bridgeStop,
	listenHostStatus,
	listenPairingRequest,
	type PairingRequest,
} from "@/lib/bridge/host";
import { errorText } from "@/lib/core/error";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { toSafeDisposer } from "@/lib/platform/tauri-events";
import {
	isRemoteVaultHandle,
	remoteCacheClear,
} from "@/lib/vault/remote/remote-vault";

const DEFAULT_RELAY = "relay.agentero.app";

export function RemoteAccessPane({ vaultPath }: { vaultPath: string | null }) {
	const { t } = useTranslation("settings");
	const [status, setStatus] = useState<BridgeStatus | null>(null);
	const [devices, setDevices] = useState<BridgeDevice[]>([]);
	const [grants, setGrants] = useState<
		Record<string, { write: boolean; agent: boolean }>
	>({});
	const [pending, setPending] = useState<PairingRequest[]>([]);
	const [offerUrl, setOfferUrl] = useState("");
	const [qrUrl, setQrUrl] = useState("");
	const [qrExpanded, setQrExpanded] = useState(false);
	const [hostName, setHostName] = useState(
		() => window.location.hostname || "Agentero",
	);
	const [busy, setBusy] = useState(false);

	const refresh = useCallback(async () => {
		const next = await bridgeHostStatus();
		setStatus(next);
		setPending(next.pendingPairings);
		if (!next.enabled || next.pendingPairings.length > 0) setQrExpanded(false);
		if (!next.enabled) {
			setOfferUrl("");
			setQrUrl("");
			setDevices([]);
			return;
		}
		const [offer, savedDevices] = await Promise.all([
			bridgeOffer(),
			bridgeDevices(),
		]);
		setOfferUrl(offer.url);
		// Keep the module edges sharp at both sizes and the quiet zone white in dark mode.
		const svg = await QRCode.toString(offer.url, {
			type: "svg",
			errorCorrectionLevel: "M",
			margin: 4,
		});
		setQrUrl(`data:image/svg+xml,${encodeURIComponent(svg)}`);
		setDevices(savedDevices.filter((device) => !device.revoked));
	}, []);

	useEffect(() => {
		if (!isTauri()) return;
		void refresh().catch((error) => notifyError(errorText(error)));
		const disposePairing = toSafeDisposer(
			listenPairingRequest((request) => {
				setQrExpanded(false);
				setPending((current) => [
					...current.filter((item) => item.requestId !== request.requestId),
					request,
				]);
			}),
		);
		const disposeStatus = toSafeDisposer(
			listenHostStatus(() => {
				void refresh().catch(() => undefined);
			}),
		);
		return () => {
			disposePairing();
			disposeStatus();
		};
	}, [refresh]);

	const start = async () => {
		if (!vaultPath || isRemoteVaultHandle(vaultPath)) return;
		setBusy(true);
		try {
			await bridgeStart({ vaultPath, hostName, relayEndpoint: DEFAULT_RELAY });
			await refresh();
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setBusy(false);
		}
	};

	const stop = async () => {
		setBusy(true);
		try {
			await bridgeStop();
			await refresh();
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setBusy(false);
		}
	};

	const respond = async (request: PairingRequest, allowed: boolean) => {
		try {
			const grant = grants[request.requestId];
			await bridgeRespondToPairing(
				request.requestId,
				allowed,
				grant?.write ?? false,
				grant?.agent ?? false,
			);
			setPending((current) =>
				current.filter((item) => item.requestId !== request.requestId),
			);
			await refresh();
		} catch (error) {
			notifyError(errorText(error));
		}
	};

	const revoke = async (deviceId: string) => {
		try {
			await bridgeRevokeDevice(deviceId);
			await refresh();
		} catch (error) {
			notifyError(errorText(error));
		}
	};

	const unavailable = !vaultPath || isRemoteVaultHandle(vaultPath);
	return (
		<>
			<PageTitle
				title={t("remoteAccess.title")}
				actions={
					unavailable ? undefined : (
						<div className="flex items-center gap-3">
							<StatusDot
								tone={status?.online ? "ok" : "idle"}
								label={
									status?.online
										? t("remoteAccess.status.online")
										: t("remoteAccess.status.offline")
								}
							/>
							<Button
								type="button"
								size="sm"
								onClick={status?.enabled ? stop : start}
								disabled={busy}
							>
								{busy ? (
									<LoaderCircle className="size-4 animate-spin" />
								) : (
									<Power className="size-4" />
								)}
								{status?.enabled
									? t("remoteAccess.stop")
									: t("remoteAccess.start")}
							</Button>
						</div>
					)
				}
			/>
			{unavailable ? (
				<p className="text-muted-foreground text-sm leading-relaxed">
					{t("remoteAccess.localVaultRequired")}
				</p>
			) : (
				<>
					<SettingsGroup>
						<SettingsRow
							label={t("remoteAccess.hostName.label")}
							htmlFor="bridge-host-name"
						>
							<Input
								id="bridge-host-name"
								value={hostName}
								onChange={(event) => setHostName(event.target.value)}
								disabled={status?.enabled}
								className="h-8 w-44"
							/>
						</SettingsRow>
					</SettingsGroup>
					{status?.lastError ? (
						<p className="mb-5 text-destructive-ink text-xs">
							{status.lastError}
						</p>
					) : null}
					{pending.length > 0 ? (
						<SettingsGroup>
							{pending.map((request) => (
								<div
									key={request.requestId}
									className="flex items-center justify-between gap-4 border-b border-(--hairline) px-3.5 py-3 last:border-b-0"
								>
									<div className="min-w-0">
										<p className="font-medium text-sm">
											{t("remoteAccess.request.title", {
												device: request.deviceName,
											})}
										</p>
										<p className="mt-0.5 font-mono text-muted-foreground text-xs">
											{t("remoteAccess.request.code", {
												code: request.verificationCode,
											})}
										</p>
										<p className="mt-2 text-xs">
											{t("remoteAccess.readAccess")}
										</p>
										{(["write", "agent"] as const).map((key) => {
											const grantId = `remote-grant-${request.requestId}-${key}`;
											return (
												<label
													key={key}
													htmlFor={grantId}
													className="mt-1.5 flex cursor-pointer items-center gap-2 text-xs"
												>
													<Checkbox
														id={grantId}
														checked={grants[request.requestId]?.[key] ?? false}
														onCheckedChange={(checked) => {
															setGrants((old) => ({
																...old,
																[request.requestId]: {
																	...(old[request.requestId] ?? {
																		write: false,
																		agent: false,
																	}),
																	[key]: checked === true,
																},
															}));
														}}
													/>
													{t(
														key === "agent"
															? "remoteAccess.runAgent"
															: "remoteAccess.writeAccess",
													)}
												</label>
											);
										})}
									</div>
									<div className="flex shrink-0 gap-2">
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => void respond(request, false)}
										>
											{t("remoteAccess.deny")}
										</Button>
										<Button
											type="button"
											size="sm"
											onClick={() => void respond(request, true)}
										>
											<ShieldCheck className="size-3.5" />
											{t("remoteAccess.approve")}
										</Button>
									</div>
								</div>
							))}
						</SettingsGroup>
					) : null}
					{status?.enabled && offerUrl ? (
						<SettingsGroup>
							<div className="flex flex-wrap items-center gap-5 px-3.5 py-4">
								{qrUrl ? (
									<PairingQrCode
										src={qrUrl}
										open={qrExpanded}
										onOpenChange={setQrExpanded}
									/>
								) : (
									<div className="grid aspect-square w-32 max-w-full place-items-center rounded-lg border">
										<Smartphone className="size-5 text-muted-foreground" />
									</div>
								)}
								<div className="min-w-0 space-y-3">
									<p className="font-medium text-sm">
										{t("remoteAccess.pairing.title")}
									</p>
									<Button
										type="button"
										variant="outline"
										size="sm"
										onClick={() =>
											void copyTextToClipboard(offerUrl, {
												successMessage: t("remoteAccess.copied"),
												errorMessage: t("remoteAccess.copyFailed"),
											})
										}
									>
										<Copy className="size-3.5" />
										{t("remoteAccess.copyLink")}
									</Button>
								</div>
							</div>
						</SettingsGroup>
					) : null}
					{status?.enabled && devices.length > 0 ? (
						<SettingsGroup>
							{devices.map((device) => (
								<div
									key={device.deviceId}
									className="flex items-center justify-between gap-3 border-b border-(--hairline) px-3.5 py-2.5 last:border-b-0"
								>
									<div className="min-w-0">
										<p className="truncate text-sm">{device.name}</p>
										<p className="truncate text-muted-foreground text-xs">
											{device.deviceId}
										</p>
									</div>
									<Button
										type="button"
										variant="ghost"
										size="icon-sm"
										aria-label={t("remoteAccess.devices.revoke", {
											device: device.name,
										})}
										onClick={() => void revoke(device.deviceId)}
									>
										<Trash2 className="size-3.5" />
									</Button>
								</div>
							))}
						</SettingsGroup>
					) : null}
				</>
			)}
			<RemoteCacheSettingsBlock />
		</>
	);
}

function PairingQrCode({
	src,
	open,
	onOpenChange,
}: {
	src: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation(["settings", "common"]);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogTrigger className="group flex w-32 max-w-full cursor-zoom-in flex-col items-center gap-2 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring/45">
				<img
					src={src}
					alt=""
					draggable={false}
					className="aspect-square w-full rounded-lg bg-white ring-1 ring-foreground/10 group-hover:ring-foreground/30"
				/>
				<span className="flex items-center gap-1 text-muted-foreground text-xs group-hover:text-foreground">
					<ZoomIn className="size-3.5" aria-hidden />
					{t("remoteAccess.enlargeQr")}
				</span>
			</DialogTrigger>
			<DialogContent
				aria-describedby={undefined}
				className="w-[min(34rem,calc(100dvh-5rem))] gap-3 p-4 sm:max-w-[calc(100%-2rem)]"
			>
				<DialogTitle className="pr-8 leading-5">
					{t("remoteAccess.qrAlt")}
				</DialogTitle>
				<DialogClose
					aria-label={t("common:close")}
					className="cursor-zoom-out rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
				>
					<img
						src={src}
						alt={t("remoteAccess.qrAlt")}
						draggable={false}
						className="aspect-square w-full rounded-lg bg-white"
					/>
				</DialogClose>
			</DialogContent>
		</Dialog>
	);
}

function RemoteCacheSettingsBlock() {
	const { t } = useTranslation("settings");
	const [busy, setBusy] = useState(false);

	const onClear = async () => {
		if (!isTauri() || busy) return;
		setBusy(true);
		try {
			await remoteCacheClear();
		} catch (e) {
			notifyError(
				e instanceof Error ? e.message : t("remoteAccess.cache.clearFailed"),
			);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="mt-4">
			<SettingsSectionLabel>
				{t("remoteAccess.cache.section")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow label={t("remoteAccess.cache.label")}>
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={busy || !isTauri()}
						onClick={() => void onClear()}
					>
						{busy
							? t("remoteAccess.cache.clearing")
							: t("remoteAccess.cache.clear")}
					</Button>
				</SettingsRow>
			</SettingsGroup>
		</div>
	);
}
