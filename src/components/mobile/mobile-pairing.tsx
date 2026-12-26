import { BrowserQRCodeReader, type IScannerControls } from "@zxing/browser";
import { Camera, Link2, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import agenteroLogo from "@/assets/agentero-logo.svg";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import { notifyError } from "@/lib/platform/notify";
import { OVERLAY_PRIORITY } from "@/lib/shell/overlay-stack";
import type { useBridgeStatus } from "./hooks/use-bridge-status";
import { isPairOfferUrl } from "./hooks/use-pair-offer-links";
import { MobileSheet } from "./mobile-sheet";

export function MobilePairing({
	bridge,
}: {
	bridge: ReturnType<typeof useBridgeStatus>;
}) {
	const { t } = useTranslation("mobile");
	const { status, pairPending, pairing, phase } = bridge;
	const [offer, setOffer] = useState("");
	const [sheet, setSheet] = useState<"scan" | "paste" | null>(null);
	const [waiting, setWaiting] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const invalid = !!offer.trim() && !isPairOfferUrl(offer.trim());
	const feedback = invalid ? t("connect.invalid") : error;
	const canRestore =
		pairing &&
		(pairing.canRestore ?? status.paired) &&
		status.lastError !== "device_revoked";
	const verifying = !!pairPending || (waiting && !status.lastError);

	useEffect(() => {
		if (pairing?.offer) {
			setOffer(pairing.offer);
			setSheet("paste");
			setError("");
		}
	}, [pairing?.offer]);

	function explain(message: string) {
		if (message === "device_revoked") return t("mobileShell.revoked");
		if (
			/operation not permitted/i.test(message) &&
			!/Android/.test(navigator.userAgent)
		)
			return t("errors.networkPermission");
		return t("connect.failed");
	}

	async function submit(value: string) {
		const url = value.trim();
		setOffer(value);
		if (!isPairOfferUrl(url)) {
			setSheet("paste");
			setError(t("connect.invalid"));
			return;
		}
		setError("");
		setBusy(true);
		try {
			const device =
				navigator.userAgent.match(/Android|iPad/)?.[0] ??
				(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1
					? "iPad"
					: "iPhone");
			await bridge.connect(url, device);
			setWaiting(true);
			setSheet(null);
		} catch (cause) {
			setSheet("paste");
			setError(explain(String(cause)));
		} finally {
			setBusy(false);
		}
	}

	async function cancel() {
		setBusy(true);
		try {
			await bridge.cancelPairing();
			setWaiting(false);
			setError("");
		} catch {
			notifyError(t("errors.connect"));
		} finally {
			setBusy(false);
		}
	}

	useOverlayRegistration(
		"mobile-pairing-pending",
		Boolean(verifying || pairing || waiting),
		() => {
			if (!busy) void cancel();
			return false;
		},
		{ priority: OVERLAY_PRIORITY.page },
	);

	return (
		<main className="flex h-full flex-col overflow-y-auto px-6 pt-[max(1.25rem,var(--mobile-safe-top))] pb-[max(1.25rem,var(--mobile-safe-bottom))]">
			<div className="m-auto flex w-full max-w-sm flex-col items-center gap-5 text-center">
				{verifying ? (
					<div role="status" className="grid w-full justify-items-center gap-3">
						<h1 className="max-w-full font-semibold text-2xl [overflow-wrap:anywhere]">
							{status.hostName || t("connect.title")}
						</h1>
						{pairPending ? (
							<>
								<p className="text-muted-foreground">{t("connect.pending")}</p>
								<p className="select-all font-semibold text-4xl tabular-nums tracking-[0.15em]">
									{pairPending.verificationCode}
								</p>
							</>
						) : (
							<>
								<LoaderCircle className="size-6 motion-safe:animate-spin" />
								<p>
									{phase
										? t(`connect.progress.${phase}`)
										: t("connect.connecting")}
								</p>
							</>
						)}
					</div>
				) : (
					<>
						<img
							src={agenteroLogo}
							alt="Agentero"
							className="size-24 [@media(max-height:500px)]:size-12"
						/>
						<div className="space-y-2">
							<h1 className="font-semibold text-2xl tracking-tight">
								{t("connect.title")}
							</h1>
							<p className="text-pretty text-muted-foreground leading-relaxed">
								{t("connect.instructions")}
							</p>
						</div>
						{status.lastError && (
							<p role="alert" className="text-destructive text-sm">
								{explain(status.lastError)}
							</p>
						)}
						<div className="grid w-full gap-2">
							<Button
								size="lg"
								className="min-h-12 rounded-2xl text-base"
								onClick={() => {
									setError("");
									setSheet("scan");
								}}
							>
								<Camera />
								{t("connect.camera")}
							</Button>
							<Button
								size="lg"
								variant="secondary"
								className="min-h-12 rounded-2xl text-base"
								onClick={() => setSheet("paste")}
							>
								<Link2 />
								{t("connect.manual")}
							</Button>
						</div>
					</>
				)}
				{(verifying || pairing || waiting) && (
					<Button
						variant="ghost"
						className="min-h-11"
						disabled={busy}
						onClick={cancel}
					>
						{canRestore ? t("mobileShell.restore") : t("connect.cancel")}
					</Button>
				)}
			</div>
			<MobileSheet
				open={!!sheet}
				onOpenChange={(open) => {
					if (!open && !busy) setSheet(null);
				}}
				onBack={() => {
					if (busy) return false;
					setSheet(null);
				}}
				title={t(sheet === "scan" ? "connect.camera" : "connect.paste")}
			>
				{sheet === "scan" ? (
					<MobileQrScanner onScan={submit} onPaste={() => setSheet("paste")} />
				) : (
					<>
						<Textarea
							value={offer}
							placeholder={t("connect.placeholder")}
							aria-label={t("connect.paste")}
							aria-invalid={!!feedback}
							aria-describedby={feedback ? "mobile-pair-error" : undefined}
							onChange={(event) => {
								setOffer(event.target.value);
								setError("");
							}}
							className="min-h-24 resize-none rounded-xl p-3"
							autoCapitalize="off"
							autoCorrect="off"
							spellCheck={false}
							disabled={busy}
						/>
						{feedback && (
							<p
								id="mobile-pair-error"
								className="text-destructive"
								role="alert"
							>
								{feedback}
							</p>
						)}
						<Button
							className="min-h-12 rounded-xl text-base"
							disabled={busy || !offer.trim() || invalid}
							onClick={() => submit(offer)}
						>
							{busy ? t("connect.connecting") : t("connect.action")}
						</Button>
					</>
				)}
			</MobileSheet>
		</main>
	);
}

function MobileQrScanner({
	onScan,
	onPaste,
}: {
	onScan: (value: string) => void;
	onPaste: () => void;
}) {
	const { t } = useTranslation("mobile");
	const videoRef = useRef<HTMLVideoElement>(null);
	const scan = useRef(onScan);
	scan.current = onScan;
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		const video = videoRef.current;
		if (!video) return;
		let active = true;
		let controls: IScannerControls | undefined;
		void new BrowserQRCodeReader()
			.decodeFromConstraints(
				{ audio: false, video: { facingMode: { ideal: "environment" } } },
				video,
				(result, _error, scanner) => {
					if (!result || !active) return;
					active = false;
					scanner.stop();
					scan.current(result.getText());
				},
			)
			.then((scanner) => {
				if (active) controls = scanner;
				else scanner.stop();
			})
			.catch(() => active && setFailed(true));
		return () => {
			active = false;
			controls?.stop();
		};
	}, []);

	return (
		<>
			{!failed && (
				<video
					ref={videoRef}
					className="aspect-square max-h-[48dvh] w-full rounded-2xl bg-black object-cover"
					muted
					playsInline
				/>
			)}
			<p role="status" className="text-center text-muted-foreground">
				{t(failed ? "connect.cameraUnavailable" : "connect.cameraHint")}
			</p>
			<Button variant={failed ? "default" : "secondary"} onClick={onPaste}>
				{t("connect.paste")}
			</Button>
		</>
	);
}
