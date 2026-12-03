import { Loader2, LogIn, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProbeDot } from "@/components/settings/provider-card";
import { SettingsRow } from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import {
	commands,
	type InstitutionAccessDetectResult,
} from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callResult } from "@/lib/core/ipc";
import { notifyError } from "@/lib/core/notify";
import { isTauri } from "@/lib/core/tauri";
import {
	type AppSettings,
	CARSI_PUBLISHER_PRESETS,
	type CarsiPublisherPreset,
	loadSettings,
	saveSettingsAsync,
} from "@/lib/settings";
import type { ProbeStatus } from "@/lib/ui/probe-status";

const CARSI_LABEL_KEYS = {
	carsiAcm: "general.institutionProxy.carsiPresets.carsiAcm",
	carsiIeee: "general.institutionProxy.carsiPresets.carsiIeee",
	carsiSpringer: "general.institutionProxy.carsiPresets.carsiSpringer",
	carsiElsevier: "general.institutionProxy.carsiPresets.carsiElsevier",
} as const;

type PublisherProbe = { status: ProbeStatus; message?: string };

/** Campus-access result is per app run: re-check manually after joining a VPN. */
let cachedDetect: InstitutionAccessDetectResult | null = null;
let autoDetectStarted = false;

/** Institutional session markers with a non-empty value (mirrors the Rust
 * `has_institutional_auth_cookie`). Anonymous load-balancer / machine cookies
 * and empty placeholders must not count as a sign-in. */
function hasInstitutionalMarker(cookie: string): boolean {
	const exact = new Set([
		"erights",
		"xpluserinfo",
		"sim-inst-token",
		"sd_remoteaccess",
		"sns_session",
		"i2kbrck",
		"almighty",
		"shibstate",
		"wengine_vpn_ticket",
	]);
	return cookie.split(";").some((pair) => {
		const eq = pair.indexOf("=");
		if (eq < 1) return false;
		const name = pair.slice(0, eq).trim().toLowerCase();
		const value = pair
			.slice(eq + 1)
			.trim()
			.replace(/^"|"$/g, "");
		if (!value) return false;
		return (
			name.startsWith("_shibsession_") ||
			exact.has(name) ||
			name.includes("athens") ||
			name.includes("ezproxy")
		);
	});
}

/** Cookie-map domains that hold a real institutional session. */
function savedCarsiDomains(cookieRaw: string): Set<string> {
	const trimmed = cookieRaw.trim();
	if (!trimmed.startsWith("{")) return new Set();
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		return new Set(
			Object.entries(parsed)
				.filter(
					([host, value]) =>
						host !== "*" &&
						typeof value === "string" &&
						hasInstitutionalMarker(value),
				)
				.map(([host]) => host.trim().toLowerCase().replace(/^\./, "")),
		);
	} catch {
		return new Set();
	}
}

/** A preset host is signed in when a saved session domain covers it (the
 * session often lives on the parent domain, e.g. sciencedirect.com). */
function hostHasSession(domains: Set<string>, host: string): boolean {
	const h = host.trim().toLowerCase();
	for (const domain of domains) {
		if (h === domain || h.endsWith(`.${domain}`)) return true;
	}
	return false;
}

/**
 * CARSI publisher sessions. CARSI authenticates the reader at each publisher,
 * so every publisher keeps its own cookie: signing in to ACM does not grant
 * IEEE. Rows share the campus account but must be authorized one by one.
 */
export function CarsiAccessBlock({ settings }: { settings: AppSettings }) {
	const { t } = useTranslation("settings");
	const [detecting, setDetecting] = useState(false);
	const [detectResult, setDetectResult] =
		useState<InstitutionAccessDetectResult | null>(cachedDetect);
	const [busyId, setBusyId] = useState<string | null>(null);
	const [probes, setProbes] = useState<Record<string, PublisherProbe>>({});

	const savedHosts = useMemo(
		() => savedCarsiDomains(settings.institutionProxyCookie),
		[settings.institutionProxyCookie],
	);

	const detectAccess = useCallback(async () => {
		setDetecting(true);
		try {
			const result = await commands.institutionAccessDetect();
			if (result.ok) {
				cachedDetect = result.data;
				setDetectResult(result.data);
			} else {
				notifyError(t("general.institutionProxy.detectFailed"), {
					description: result.error?.message,
				});
			}
		} catch (error) {
			notifyError(t("general.institutionProxy.detectFailed"), {
				description: errorText(error),
			});
		} finally {
			setDetecting(false);
		}
	}, [t]);

	// Entering CARSI mode probes campus access once per app run so a direct
	// subscription shows up without any sign-in.
	useEffect(() => {
		if (settings.institutionProxyType !== "carsi") return;
		if (autoDetectStarted || cachedDetect || !isTauri()) return;
		autoDetectStarted = true;
		void detectAccess();
	}, [detectAccess, settings.institutionProxyType]);

	const probePublisher = useCallback(
		async (preset: CarsiPublisherPreset, notifyAuth = true) => {
			setProbes((prev) => ({
				...prev,
				[preset.id]: { status: "probing" },
			}));
			try {
				const result = await commands.institutionProxyProbe(preset.prefix);
				setProbes((prev) => ({
					...prev,
					[preset.id]:
						result.ok && result.data
							? {
									status: "ok",
									message: t(
										`general.institutionProxy.probeScope.${result.data.scope}`,
										result.data,
									),
								}
							: {
									status: "fail",
									message: result.error?.message ?? "failed",
								},
				}));
				if (
					notifyAuth &&
					result.error?.code === "institution_proxy_auth_required"
				) {
					notifyError(t("general.institutionProxy.cookieExpired"));
				}
				return result.ok && Boolean(result.data);
			} catch (error) {
				setProbes((prev) => ({
					...prev,
					[preset.id]: {
						status: "fail",
						message: errorText(error),
					},
				}));
				return false;
			}
		},
		[t],
	);

	const loginPublisher = useCallback(
		async (preset: CarsiPublisherPreset) => {
			setBusyId(preset.id);
			try {
				await saveSettingsAsync({
					...loadSettings(),
					institutionProxyType: "carsi",
					institutionProxyPrefix: preset.prefix,
				});
				const captured = await callResult(() =>
					commands.institutionProxyLoginOpen(preset.prefix, false),
				);
				// Verify in the background: the login window closes as soon as the
				// SSO round-trip lands, so the button should not wait for the PDF
				// probe. ACM binds the institution session server-side and can
				// still answer the first PDF probe with a login wall, so a failure
				// is retried once before it is reported as an expired login.
				if (captured) {
					void (async () => {
						if (await probePublisher(preset, false)) return;
						await new Promise((resolve) => setTimeout(resolve, 4000));
						await probePublisher(preset);
					})();
				}
			} catch (error) {
				notifyError(t("general.institutionProxy.loginFailed"), {
					description: errorText(error),
				});
			} finally {
				setBusyId(null);
			}
		},
		[t, probePublisher],
	);

	const busy = busyId !== null;
	const detectSummary = detectResult
		? detectResult.needsGateway
			? t("general.institutionProxy.detectNeedsGateway")
			: t("general.institutionProxy.detectDirectOk")
		: detecting
			? t("general.institutionProxy.probeProbing")
			: null;

	return (
		<>
			<p className="border-b border-border/50 px-3.5 py-2.5 text-muted-foreground text-xs leading-relaxed">
				{t("general.institutionProxy.carsiIntro")}
			</p>
			<SettingsRow
				label={t("general.institutionProxy.detectLabel")}
				description={detectSummary ?? t("general.institutionProxy.detectHint")}
			>
				<div className="flex items-center gap-2">
					{detectResult ? (
						<>
							<ProbeDot
								status={detectResult.ieee.directOk ? "ok" : "fail"}
								configured
								label={`IEEE: ${detectResult.ieee.status}`}
							/>
							<span className="text-muted-foreground text-xs">IEEE</span>
							<ProbeDot
								status={detectResult.acm.directOk ? "ok" : "fail"}
								configured
								label={`ACM: ${detectResult.acm.status}`}
							/>
							<span className="text-muted-foreground text-xs">ACM</span>
						</>
					) : null}
					<Button
						size="sm"
						variant="outline"
						className="h-8 gap-1.5 text-xs"
						disabled={!isTauri() || detecting}
						onClick={() => void detectAccess()}
					>
						{detecting ? (
							<Loader2 className="size-3.5 animate-spin" />
						) : (
							<ShieldCheck className="size-3.5" />
						)}
						{t("general.institutionProxy.detectAction")}
					</Button>
				</div>
			</SettingsRow>
			{CARSI_PUBLISHER_PRESETS.map((preset) => {
				const saved = hostHasSession(savedHosts, preset.host);
				const directOk =
					preset.id === "carsiIeee"
						? Boolean(detectResult?.ieee.directOk)
						: preset.id === "carsiAcm"
							? Boolean(detectResult?.acm.directOk)
							: false;
				const probe = probes[preset.id];
				const status: ProbeStatus =
					probe?.status === "probing"
						? "probing"
						: probe?.status === "ok"
							? "ok"
							: probe?.status === "fail"
								? "fail"
								: directOk
									? "ok"
									: saved
										? "ok"
										: "idle";
				const statusText =
					probe?.status === "probing"
						? t("general.institutionProxy.testing")
						: probe?.status === "ok"
							? t("general.institutionProxy.probeOk")
							: probe?.status === "fail"
								? t("general.institutionProxy.probeFail")
								: directOk
									? t("general.institutionProxy.carsiDirect")
									: saved
										? t("general.institutionProxy.carsiSaved")
										: t("general.institutionProxy.carsiNotSaved");
				return (
					<SettingsRow
						key={preset.id}
						label={t(CARSI_LABEL_KEYS[preset.id])}
						description={preset.host}
					>
						<div className="flex items-center gap-2">
							<ProbeDot
								status={status}
								configured={status !== "idle"}
								label={statusText}
							/>
							<span className="w-20 text-right text-muted-foreground text-xs">
								{statusText}
							</span>
							<Button
								variant="ghost"
								size="icon"
								className="size-8"
								title={t("general.institutionProxy.test")}
								aria-label={t("general.institutionProxy.test")}
								disabled={!isTauri() || busy}
								onClick={() => void probePublisher(preset)}
							>
								<RefreshCw className="size-3.5" />
							</Button>
							<Button
								size="sm"
								className="h-8 gap-1.5 text-xs"
								disabled={!isTauri() || busy}
								onClick={() => void loginPublisher(preset)}
							>
								{busyId === preset.id ? (
									<Loader2 className="size-3.5 animate-spin" />
								) : (
									<LogIn className="size-3.5" />
								)}
								{busyId === preset.id
									? t("general.institutionProxy.testing")
									: saved
										? t("general.institutionProxy.carsiRelogin")
										: t("general.institutionProxy.login")}
							</Button>
						</div>
					</SettingsRow>
				);
			})}
		</>
	);
}
