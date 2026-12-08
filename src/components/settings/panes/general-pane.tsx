import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type InstitutionProxyPresetOption,
	InstitutionProxyRow,
	NetworkProxyRow,
} from "@/components/settings/agent-common-rows";
import {
	PageTitle,
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import type { SettingsHostContext } from "@/components/settings/types";
import { SidebarBrowserCookies } from "@/components/shell/sidebar-browser-cookies";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { commands, type InstitutionProxyProbe } from "@/lib/core/bindings";
import { errorText } from "@/lib/core/error";
import { callApi, callResult } from "@/lib/core/ipc";
import { notifyError, notifySuccess } from "@/lib/core/notify";
import { isTauri } from "@/lib/core/tauri";
import {
	PAPER_TREE_LABEL_MODES,
	PAPER_TREE_SORT_MODES,
	type PaperTreeLabelMode,
	type PaperTreeSortMode,
} from "@/lib/paper";
import {
	type AppSettings,
	AUTO_UPDATE_INTERNAL_LINKS,
	type AutoUpdateInternalLinks,
	loadSettings,
	PAPER_NOTE_MODES,
	type PaperNoteMode,
	saveSettingsAsync,
} from "@/lib/settings";
import { DEFAULT_NETWORK_PROXY_URL } from "@/lib/settings/defaults";
import { requestSystemNotificationPermission } from "@/lib/system/notifications";
import type { ProbeStatus } from "@/lib/ui/probe-status";
import { notesTemplateSeed } from "@/lib/vault/note-template";
import { supportsSidebarBrowser } from "@/lib/web-view/sidebar-browser-url";
import { AlphaXivAuthCard } from "./general/alphaxiv-auth-card";
import { CarsiAccessBlock } from "./general/carsi-access-block";
import { ConnectorSettingsBlock } from "./general/connector-settings-block";
import { EasyScholarSettingsBlock } from "./general/easy-scholar-settings-block";
import { FinderIntegrationRow } from "./general/finder-integration-row";
import { McpSettingsBlock } from "./general/mcp-settings-block";
import { OpenReviewAuthRow } from "./general/openreview-auth-row";
import { PrivacySettingsBlock } from "./general/privacy-settings-block";
import { TerminalAppRow } from "./general/terminal-app-row";

type ProxyPresetOption = InstitutionProxyPresetOption & { autoLogin?: boolean };

export function GeneralPane({
	settings,
	patch,
	hostContext,
	vaultPath = null,
}: {
	settings: AppSettings;
	patch: (p: Partial<AppSettings>) => void;
	hostContext: SettingsHostContext;
	vaultPath?: string | null;
}) {
	const { t } = useTranslation("settings");
	const [proxyUrlDraft, setProxyUrlDraft] = useState(settings.networkProxyUrl);
	const [easyScholarKeyDraft, setEasyScholarKeyDraft] = useState(
		settings.easyScholarKey,
	);
	// OS system proxy detected by the Host (Windows "Internet Settings"); used
	// automatically while the app proxy is off — surface it for transparency.
	const [systemProxy, setSystemProxy] = useState<string | null>(null);
	const [prefixDraft, setPrefixDraft] = useState<string>();
	const [cookieDraft, setCookieDraft] = useState<{
		prefix: string;
		value: string;
	}>();
	const proxyPrefix = prefixDraft ?? settings.institutionProxyPrefix;
	const prefix = proxyPrefix.trim().replace(/\/+$/, "");
	const proxyCookie =
		cookieDraft?.prefix === prefix
			? cookieDraft.value
			: prefix === settings.institutionProxyPrefix
				? settings.institutionProxyCookie
				: "";
	const [institutionProxyPresets, setInstitutionProxyPresets] = useState<
		ProxyPresetOption[]
	>([]);
	const [institutionProxyTesting, setInstitutionProxyTesting] = useState(false);
	const [institutionProxyResult, setInstitutionProxyResult] = useState<
		| { status: "ok"; probe: InstitutionProxyProbe }
		| { status: "fail"; message: string }
		| undefined
	>(undefined);
	const commitInstitutionProxy = () => {
		if (prefixDraft === undefined && cookieDraft === undefined) return;
		if (prefix !== settings.institutionProxyPrefix) {
			setInstitutionProxyResult(undefined);
		}
		setPrefixDraft(undefined);
		setCookieDraft(undefined);
		patch({
			institutionProxyPrefix: prefix,
			institutionProxyCookie: proxyCookie.trim(),
		});
	};
	const proxyConfigKey = JSON.stringify([
		settings.institutionProxyType,
		settings.institutionProxyPrefix,
		settings.institutionProxyCookie,
	]);
	const proxyProbeGeneration = useRef({ configKey: proxyConfigKey });
	useEffect(() => {
		proxyProbeGeneration.current = { configKey: proxyConfigKey };
		setInstitutionProxyResult(undefined);
		setInstitutionProxyTesting(false);
	}, [proxyConfigKey]);
	const testInstitutionProxy = useCallback(async () => {
		const generation = { configKey: proxyProbeGeneration.current.configKey };
		proxyProbeGeneration.current = generation;
		setInstitutionProxyTesting(true);
		setInstitutionProxyResult(undefined);
		try {
			const result = await commands.institutionProxyProbe(null);
			if (generation !== proxyProbeGeneration.current) return;
			setInstitutionProxyResult(
				result.ok && result.data
					? { status: "ok", probe: result.data }
					: { status: "fail", message: result.error?.message ?? "failed" },
			);
			if (result.error?.code === "institution_proxy_auth_required") {
				notifyError(t("general.institutionProxy.cookieExpired"));
			}
		} catch (error) {
			if (generation !== proxyProbeGeneration.current) return;
			setInstitutionProxyResult({
				status: "fail",
				message: error instanceof Error ? error.message : "failed",
			});
		} finally {
			if (generation === proxyProbeGeneration.current)
				setInstitutionProxyTesting(false);
		}
	}, [t]);
	const connectInstitutionProxy = useCallback(
		async (next: AppSettings, autoLogin: boolean) => {
			try {
				await saveSettingsAsync(next, { rollbackOnError: true });
			} catch (error) {
				notifyError(errorText(error));
				return;
			}
			const selected = loadSettings();
			if (
				selected.institutionProxyPrefix !== next.institutionProxyPrefix ||
				selected.institutionProxyType !== next.institutionProxyType
			)
				return;
			try {
				const captured = await callResult(() =>
					commands.institutionProxyLoginOpen(
						next.institutionProxyPrefix,
						autoLogin,
					),
				);
				if (captured) void testInstitutionProxy();
			} catch (error) {
				notifyError(t("general.institutionProxy.loginFailed"), {
					description: errorText(error),
				});
			}
		},
		[t, testInstitutionProxy],
	);
	const openInstitutionLogin = () =>
		connectInstitutionProxy(
			{
				...settings,
				institutionProxyPrefix: prefix,
				institutionProxyCookie: proxyCookie.trim(),
			},
			false,
		);
	useEffect(() => {
		if (!isTauri()) return;
		let cancelled = false;
		void commands.institutionProxyPresets().then((result) => {
			if (cancelled || !result.ok || !result.data) return;
			setInstitutionProxyPresets(
				result.data.map((preset) => ({
					id: preset.id,
					kind: preset.kind,
					prefix: preset.prefix,
					autoLogin: preset.autoLogin,
					label: t(`general.institutionProxy.presets.${preset.id}`, {
						defaultValue: preset.id,
					}),
				})),
			);
		});
		return () => {
			cancelled = true;
		};
	}, [t]);
	const selectInstitutionProxyPreset = useCallback(
		(preset: ProxyPresetOption) => {
			const changed =
				preset.prefix !== settings.institutionProxyPrefix ||
				preset.kind !== settings.institutionProxyType;
			setPrefixDraft(undefined);
			setCookieDraft(undefined);
			if (changed) setInstitutionProxyResult(undefined);
			const next = {
				institutionProxyPrefix: preset.prefix,
				institutionProxyType: preset.kind,
				institutionProxyCookie: changed ? "" : settings.institutionProxyCookie,
			};
			if (preset.autoLogin) {
				void connectInstitutionProxy({ ...settings, ...next }, true);
			} else {
				patch(next);
			}
		},
		[connectInstitutionProxy, patch, settings],
	);
	const institutionProxyProbeStatus: ProbeStatus = institutionProxyTesting
		? "probing"
		: (institutionProxyResult?.status ?? "idle");
	const institutionProxyProbeLabel = t(
		institutionProxyProbeStatus === "probing"
			? "general.institutionProxy.probeProbing"
			: institutionProxyProbeStatus === "ok"
				? "general.institutionProxy.probeOk"
				: institutionProxyProbeStatus === "fail"
					? "general.institutionProxy.probeFail"
					: "general.institutionProxy.probeIdle",
	);
	const institutionProxyProbeDetail =
		institutionProxyResult?.status === "ok"
			? t(
					`general.institutionProxy.probeScope.${institutionProxyResult.probe.scope}`,
					institutionProxyResult.probe,
				)
			: institutionProxyResult?.message;
	const institutionProxyTypeRow = (
		<SettingsRow
			label={t("general.institutionProxy.typeLabel")}
			htmlFor="institution-proxy-type"
		>
			<Select
				value={settings.institutionProxyType}
				onValueChange={(institutionProxyType) => {
					// Keep the CARSI session map when toggling modes; gateway
					// cookies are cleared so they never leak into CARSI.
					const keepCookie =
						institutionProxyType === "carsi" ||
						settings.institutionProxyType === "carsi";
					patch({
						institutionProxyType,
						...(keepCookie ? {} : { institutionProxyCookie: "" }),
					});
				}}
			>
				<SelectTrigger
					id="institution-proxy-type"
					size="sm"
					className="h-8 w-44 text-xs"
					disabled={!isTauri()}
				>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="auto" className="text-xs">
						{t("general.institutionProxy.typeAuto")}
					</SelectItem>
					<SelectItem value="ezproxy" className="text-xs">
						{t("general.institutionProxy.typeEzproxy")}
					</SelectItem>
					<SelectItem value="wengine" className="text-xs">
						{t("general.institutionProxy.typeWengine")}
					</SelectItem>
					<SelectItem value="subdomain" className="text-xs">
						{t("general.institutionProxy.typeSubdomain")}
					</SelectItem>
					<SelectItem value="carsi" className="text-xs">
						{t("general.institutionProxy.typeCarsi")}
					</SelectItem>
				</SelectContent>
			</Select>
		</SettingsRow>
	);
	const [seedingTemplate, setSeedingTemplate] = useState(false);

	// Custom note mode seeds `.agentero/templates/NOTES.md` in the active vault;
	// remote vaults have no local template file to create.
	const canSeedTemplate = Boolean(vaultPath) && hostContext.kind === "local";

	const seedTemplate = async () => {
		if (!vaultPath || !canSeedTemplate) return;
		setSeedingTemplate(true);
		try {
			const res = await notesTemplateSeed(vaultPath);
			notifySuccess(
				t(
					res.created
						? "general.paperNoteMode.seedCreated"
						: "general.paperNoteMode.seedExists",
				),
			);
		} catch (e) {
			notifyError(errorText(e));
		} finally {
			setSeedingTemplate(false);
		}
	};

	useEffect(() => {
		setProxyUrlDraft(settings.networkProxyUrl);
	}, [settings.networkProxyUrl]);

	useEffect(() => {
		setEasyScholarKeyDraft(settings.easyScholarKey);
	}, [settings.easyScholarKey]);

	useEffect(() => {
		if (!isTauri()) return;
		let cancelled = false;
		void callApi(() => commands.networkSystemProxy())
			.then((p) => {
				if (!cancelled) setSystemProxy(p ?? null);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, []);

	return (
		<>
			<PageTitle title={t("general.title")} />
			{hostContext.kind === "remote" ? (
				<p className="mb-3 rounded-lg border border-sky-500/25 bg-sky-500/5 px-3 py-2 text-muted-foreground text-xs leading-relaxed">
					{t("host.remoteContextHint", {
						host: hostContext.label,
						path: hostContext.remotePath || "—",
					})}
				</p>
			) : null}
			<SettingsSectionLabel>
				{t("general.sections.papers")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow label={t("general.paperTreeLabelMode.label")}>
					<Select
						value={settings.paperTreeLabelMode}
						onValueChange={(v) =>
							patch({ paperTreeLabelMode: v as PaperTreeLabelMode })
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PAPER_TREE_LABEL_MODES.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`general.paperTreeLabelMode.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow label={t("general.paperTreeSortMode.label")}>
					<Select
						value={settings.paperTreeSortMode}
						onValueChange={(v) =>
							patch({ paperTreeSortMode: v as PaperTreeSortMode })
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PAPER_TREE_SORT_MODES.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`general.paperTreeSortMode.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow label={t("general.paperNoteMode.label")}>
					<Select
						value={settings.paperNoteMode}
						onValueChange={(v) => patch({ paperNoteMode: v as PaperNoteMode })}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PAPER_NOTE_MODES.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`general.paperNoteMode.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				{settings.paperNoteMode === "custom" ? (
					<SettingsRow
						label={
							<code className="font-mono text-muted-foreground text-xs">
								.agentero/templates/NOTES.md
							</code>
						}
					>
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									type="button"
									variant="outline"
									size="sm"
									disabled={seedingTemplate || !canSeedTemplate}
									aria-label={t("general.paperNoteMode.seed")}
									onClick={() => void seedTemplate()}
								>
									{t("general.paperNoteMode.seed")}
								</Button>
							</TooltipTrigger>
							<TooltipContent>{t("general.paperNoteMode.seed")}</TooltipContent>
						</Tooltip>
					</SettingsRow>
				) : null}
				<SettingsRow
					label={t("general.autoOpenPaperNotes.label")}
					htmlFor="auto-open-paper-notes"
				>
					<Switch
						id="auto-open-paper-notes"
						checked={settings.autoOpenPaperNotes}
						onCheckedChange={(v) => patch({ autoOpenPaperNotes: v })}
					/>
				</SettingsRow>
				<SettingsRow
					label={t("general.autoIngest.label")}
					htmlFor="auto-ingest"
				>
					<Switch
						id="auto-ingest"
						checked={settings.autoIngest}
						onCheckedChange={(v) => patch({ autoIngest: v })}
					/>
				</SettingsRow>
				<SettingsRow
					label={t("general.replaceCurrentTabOnOpenPaper.label")}
					htmlFor="replace-current-tab-on-open-paper"
				>
					<Switch
						id="replace-current-tab-on-open-paper"
						checked={settings.replaceCurrentTabOnOpenPaper}
						onCheckedChange={(v) => patch({ replaceCurrentTabOnOpenPaper: v })}
					/>
				</SettingsRow>
				<SettingsRow label={t("general.autoUpdateInternalLinks.label")}>
					<Select
						value={settings.autoUpdateInternalLinks}
						onValueChange={(value) =>
							patch({
								autoUpdateInternalLinks: value as AutoUpdateInternalLinks,
							})
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{AUTO_UPDATE_INTERNAL_LINKS.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`general.autoUpdateInternalLinks.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow label={t("general.batchImportConcurrency.label")}>
					<Select
						value={String(settings.batchImportConcurrency)}
						onValueChange={(value) =>
							patch({ batchImportConcurrency: Number(value) })
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{Array.from({ length: 10 }, (_, index) => index + 1).map(
								(value) => (
									<SelectItem key={value} value={String(value)}>
										{t("general.batchImportConcurrency.value", { value })}
									</SelectItem>
								),
							)}
						</SelectContent>
					</Select>
				</SettingsRow>
			</SettingsGroup>

			{supportsSidebarBrowser() ? (
				<>
					<SettingsSectionLabel className="mt-4">
						{t("general.browser.section")}
					</SettingsSectionLabel>
					<SettingsGroup>
						<SidebarBrowserCookies presentation="settings" />
					</SettingsGroup>
				</>
			) : null}

			<SettingsSectionLabel className="mt-4">
				{t("general.sections.network")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<NetworkProxyRow
					htmlFor="network-proxy-enabled"
					label={t("general.networkProxy.label")}
					description={
						!settings.networkProxyEnabled && systemProxy
							? t("general.networkProxy.systemDetected", {
									url: systemProxy,
								})
							: undefined
					}
					proxyUrl={proxyUrlDraft}
					proxyEnabled={settings.networkProxyEnabled}
					onProxyUrlChange={setProxyUrlDraft}
					onCommitProxyUrl={() =>
						patch({
							networkProxyUrl:
								proxyUrlDraft.trim() || DEFAULT_NETWORK_PROXY_URL,
						})
					}
					onToggleProxy={(networkProxyEnabled) =>
						patch({ networkProxyEnabled })
					}
				/>
			</SettingsGroup>
			<SettingsGroup>
				<InstitutionProxyRow
					htmlFor="institution-proxy-prefix"
					label={t("general.institutionProxy.label")}
					prefix={proxyPrefix}
					cookie={proxyCookie}
					typeRow={institutionProxyTypeRow}
					prefixPlaceholder={
						settings.institutionProxyType === "ezproxy"
							? "https://webvpn.example.edu/login?url="
							: settings.institutionProxyType === "carsi"
								? "https://dl.acm.org/action/ssostart"
								: "https://webvpn.example.edu"
					}
					cookiePlaceholder={t("general.institutionProxy.cookiePlaceholder")}
					cookieLabel={t("general.institutionProxy.cookieLabel")}
					loginLabel={t("general.institutionProxy.login")}
					testLabel={t("general.institutionProxy.test")}
					testingLabel={t("general.institutionProxy.testing")}
					presetsLabel={t("general.institutionProxy.presetsLabel")}
					presets={institutionProxyPresets}
					onPrefixChange={setPrefixDraft}
					onCookieChange={(value) => setCookieDraft({ prefix, value })}
					onPresetSelect={selectInstitutionProxyPreset}
					onCommit={commitInstitutionProxy}
					onTest={() => void testInstitutionProxy()}
					onLogin={() => void openInstitutionLogin()}
					testing={institutionProxyTesting}
					probeStatus={institutionProxyProbeStatus}
					probeLabel={institutionProxyProbeLabel}
					probeDetail={institutionProxyProbeDetail}
					credentialsHidden={settings.institutionProxyType === "carsi"}
				/>
				{settings.institutionProxyType === "carsi" ? (
					<CarsiAccessBlock settings={settings} />
				) : null}
			</SettingsGroup>
			<SettingsSectionLabel className="mt-4">
				{t("general.sections.integrations")}
			</SettingsSectionLabel>
			<ConnectorSettingsBlock settings={settings} patch={patch} />
			<EasyScholarSettingsBlock
				savedKey={settings.easyScholarKey}
				keyDraft={easyScholarKeyDraft}
				onKeyDraftChange={setEasyScholarKeyDraft}
				ranks={settings.easyScholarRanks}
				onRanksChange={async (next) => {
					try {
						await saveSettingsAsync({
							...settings,
							easyScholarRanks: next,
						});
					} catch (e) {
						notifyError(errorText(e));
					}
				}}
				onCommitKey={async (value) => {
					const trimmed = value.trim();
					const next = await saveSettingsAsync({
						...settings,
						easyScholarKey: trimmed,
					});
					setEasyScholarKeyDraft(next.easyScholarKey);
				}}
			/>
			<AlphaXivAuthCard alphaxiv={settings.alphaxiv} />
			<SettingsGroup>
				<OpenReviewAuthRow
					cookie={settings.openreviewCookie}
					expiresAt={settings.openreviewCookieExpiresAt}
				/>
			</SettingsGroup>
			<SettingsSectionLabel>{t("general.sections.mcp")}</SettingsSectionLabel>
			<McpSettingsBlock
				settings={settings}
				patch={patch}
				disabled={hostContext.kind === "remote"}
			/>
			<SettingsSectionLabel className="mt-4">
				{t("general.sections.system")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<TerminalAppRow
					value={settings.terminalApp}
					onChange={(terminalApp) => patch({ terminalApp })}
				/>
				<FinderIntegrationRow />
				<SettingsRow
					label={t("general.systemNotifications.label")}
					description={t("general.systemNotifications.description")}
					htmlFor="system-notifications-enabled"
				>
					<Switch
						id="system-notifications-enabled"
						checked={settings.systemNotificationsEnabled}
						onCheckedChange={(checked) => {
							if (!checked) {
								patch({ systemNotificationsEnabled: false });
								return;
							}
							void requestSystemNotificationPermission().then((granted) => {
								if (granted) patch({ systemNotificationsEnabled: true });
								else notifyError(t("general.systemNotifications.denied"));
							});
						}}
					/>
				</SettingsRow>
			</SettingsGroup>
			<PrivacySettingsBlock settings={settings} patch={patch} />
		</>
	);
}
