import {
	Check,
	ChevronRight,
	ExternalLink,
	Info,
	RotateCcw,
	Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	AgentModelSelects,
	useAgentModelCatalog,
} from "@/components/settings/agent-model-picker";
import {
	PROVIDER_INPUT_CLASS,
	ProbeDot,
	ProviderCard,
	ProviderCardHeader,
	ProviderFieldRow,
} from "@/components/settings/provider-card";
import {
	PageTitle,
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { TranslateBaseUrlInput } from "@/components/settings/translate-base-url-input";
import { Button } from "@/components/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { accountSurfaceEnabled } from "@/features/account/visibility";
import { BUILTIN_PROVIDER_ID } from "@/lib/core/builtin";
import { notifyError } from "@/lib/core/notify";
import { openExternalUrl } from "@/lib/core/open-external";
import { hasSecret, isSecretMask, maskSecret } from "@/lib/core/secret-mask";
import { isTauri } from "@/lib/core/tauri";
import { cn } from "@/lib/core/utils";
import { readerColors } from "@/lib/pdf/reader-colors";
import type {
	AppSettings,
	CommercialTranslateProviderId,
	TranslateProviderConfig,
	TranslateProviderId,
	TranslateTargetLang,
} from "@/lib/settings";
import { saveSettingsAsync } from "@/lib/settings";
import { HOST_SETTINGS } from "@/lib/settings/host-defaults";
import {
	applyOpenAiCompatibleTranslatePreset,
	COMMERCIAL_MT_DEFAULT_BASE_URLS,
	COMMERCIAL_MT_PROVIDER_IDS,
	type CommercialMtProbeMap,
	DEFAULT_TRANSLATE_PROMPT_TEMPLATE,
	FREE_MT_PROVIDER_IDS,
	type FreeMtProbeMap,
	type FreeMtProbeStatus,
	isCommercialProviderConfigured,
	isCommercialTranslateProvider,
	isFreeMtProvider,
	listSelectableProviders,
	probeCommercialMtProvider,
	probeFreeMtProviders,
	resolveCommercialMtDocsUrl,
	translateSystemTemplateIssue,
	translateUserTemplateIssue,
} from "@/lib/translate";
import {
	DEFAULT_TRANSLATE_SETTINGS,
	EMPTY_TRANSLATE_PROVIDER_CONFIG,
	TRANSLATE_CONCURRENCY_CHOICES,
} from "@/lib/translate/defaults";
import { clearDictionaryCache } from "@/lib/translate/dictionary-cache";
import { extraRequestBodyIssue } from "@/lib/translate/request-options";
import type { ProbeStatus } from "@/lib/ui/probe-status";

/** Resolve API key for save/probe: draft wins; otherwise keep stored (may be mask). */
function resolveApiKeyDraft(draft: string | undefined, stored: string): string {
	if (draft !== undefined) return draft.trim();
	return stored.trim();
}

type ProviderStatusKind = FreeMtProbeStatus | "unconfigured";

const PROBE_LABEL_KEYS = {
	ok: "translate.provider.probeOk",
	fail: "translate.provider.probeFail",
	probing: "translate.provider.probeProbing",
	idle: "translate.provider.probeIdle",
} as const satisfies Record<ProbeStatus, string>;

/**
 * API service cards lead with the generic OpenAI-compatible endpoint; the
 * vendor-specific engines keep their canonical order.
 */
const API_SERVICE_PROVIDER_IDS: CommercialTranslateProviderId[] = [
	"openaiCompatible",
	...COMMERCIAL_MT_PROVIDER_IDS.filter((id) => id !== "openaiCompatible"),
];

function ProviderStatusDot({
	kind,
	label,
}: {
	kind: ProviderStatusKind;
	label: string;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<ProbeDot
					status={kind === "unconfigured" ? "idle" : kind}
					configured={kind !== "unconfigured"}
					label={label}
				/>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

export function TranslatePane({
	settings,
	patch,
	onOpenAgentSettings,
	vaultPath,
}: {
	settings: AppSettings;
	vaultPath?: string | null;
	patch: (p: Partial<AppSettings>) => void;
	onOpenAgentSettings?: () => void;
}) {
	const { t } = useTranslation("settings");
	const tr = settings.translate;
	const [dictionaryCacheState, setDictionaryCacheState] = useState<
		"idle" | "clearing" | "cleared"
	>("idle");
	useEffect(() => {
		if (dictionaryCacheState !== "cleared") return;
		const timer = setTimeout(() => setDictionaryCacheState("idle"), 1500);
		return () => clearTimeout(timer);
	}, [dictionaryCacheState]);
	const clearLookupCache = async () => {
		setDictionaryCacheState("clearing");
		try {
			await clearDictionaryCache(vaultPath);
			setDictionaryCacheState("cleared");
		} catch {
			setDictionaryCacheState("idle");
			notifyError(t("translate.cache.dictionary.clearFailed"));
		}
	};
	const storedSystem = tr.customSystem || tr.customPrompt;
	const [systemDraft, setSystemDraft] = useState(storedSystem);
	const [userDraft, setUserDraft] = useState(tr.customUser);
	const [systemError, setSystemError] = useState<string | null>(null);
	const [userError, setUserError] = useState<string | null>(null);
	useEffect(() => {
		setSystemDraft(tr.customSystem || tr.customPrompt);
		setSystemError(null);
	}, [tr.customSystem, tr.customPrompt]);
	useEffect(() => {
		setUserDraft(tr.customUser);
		setUserError(null);
	}, [tr.customUser]);
	const patchTranslate = useCallback(
		(partial: Partial<typeof tr>) =>
			patch({ translate: { ...tr, ...partial } }),
		[patch, tr],
	);
	useEffect(() => {
		if (!accountSurfaceEnabled && tr.provider === BUILTIN_PROVIDER_ID) {
			patchTranslate({ provider: DEFAULT_TRANSLATE_SETTINGS.provider });
		}
	}, [patchTranslate, tr.provider]);
	const showAgent = tr.provider === "agent";
	const getProviderConfig = useCallback(
		(id: CommercialTranslateProviderId): TranslateProviderConfig =>
			tr.providerConfigs[id] ?? EMPTY_TRANSLATE_PROVIDER_CONFIG,
		[tr.providerConfigs],
	);
	/**
	 * Free MT and Agent always; hosted Agentero only in account-enabled builds;
	 * commercial only when configured (or currently selected).
	 */
	const providers = useMemo(
		() =>
			listSelectableProviders().filter((s) => {
				if (!isCommercialTranslateProvider(s.id)) return true;
				if (tr.provider === s.id) return true;
				return isCommercialProviderConfigured(s.id, getProviderConfig(s.id));
			}),
		[getProviderConfig, tr.provider],
	);
	/** Free-MT probe status (Agent never probed here). */
	const [probeMap, setProbeMap] = useState<FreeMtProbeMap>({});
	const probeAbortRef = useRef<AbortController | null>(null);
	const probingRef = useRef(false);
	const [commercialProbeMap, setCommercialProbeMap] =
		useState<CommercialMtProbeMap>({});
	const commercialProbeAbortRef = useRef<
		Partial<Record<CommercialTranslateProviderId, AbortController>>
	>({});
	/** In-progress edits (API key, base URL, …) not written until Confirm. */
	const [configDrafts, setConfigDrafts] = useState<
		Partial<
			Record<CommercialTranslateProviderId, Partial<TranslateProviderConfig>>
		>
	>({});
	const setDraftField = useCallback(
		(
			providerId: CommercialTranslateProviderId,
			partial: Partial<TranslateProviderConfig>,
		) => {
			setConfigDrafts((prev) => ({
				...prev,
				[providerId]: { ...prev[providerId], ...partial },
			}));
		},
		[],
	);
	/** OpenAI-compatible advanced fields (concurrency / extra JSON) start collapsed. */
	const [advancedOpen, setAdvancedOpen] = useState(false);

	/**
	 * The generic OpenAI-compatible engine names no model, so once one is
	 * configured (or being typed) the option reads as that model instead.
	 */
	const providerOptionLabel = useCallback(
		(id: TranslateProviderId, nameKey: string) => {
			if (id === "openaiCompatible") {
				const model = (
					configDrafts.openaiCompatible?.model ??
					tr.providerConfigs.openaiCompatible?.model ??
					""
				).trim();
				if (model) return model;
			}
			return t(
				`translate.provider.${nameKey}` as "translate.provider.tencenttransmart",
			);
		},
		[
			configDrafts.openaiCompatible?.model,
			tr.providerConfigs.openaiCompatible?.model,
			t,
		],
	);

	const agentModelValue = useMemo(
		() => ({ agentId: tr.agentId, modelId: tr.modelId }),
		[tr.agentId, tr.modelId],
	);
	const onAgentModelChange = useCallback(
		(next: { agentId: string; modelId: string }) => {
			patchTranslate(next);
		},
		[patchTranslate],
	);
	const agentModelCatalog = useAgentModelCatalog({
		active: showAgent,
		value: agentModelValue,
		onChange: onAgentModelChange,
	});

	/** Parallel free-MT probe when the default-service Select opens. */
	const runFreeMtProbe = useCallback(() => {
		if (!isTauri() || probingRef.current) return;
		probingRef.current = true;
		probeAbortRef.current?.abort();
		const ac = new AbortController();
		probeAbortRef.current = ac;

		const initial: FreeMtProbeMap = {};
		for (const id of FREE_MT_PROVIDER_IDS) {
			if (id === BUILTIN_PROVIDER_ID) continue;
			initial[id] = "probing";
		}
		setProbeMap(initial);

		void probeFreeMtProviders({
			signal: ac.signal,
			onResult: (id, ok) => {
				if (ac.signal.aborted) return;
				setProbeMap((prev) => ({
					...prev,
					[id]: ok ? "ok" : "fail",
				}));
			},
		}).finally(() => {
			if (probeAbortRef.current === ac) {
				probingRef.current = false;
			}
		});
	}, []);

	const runCommercialProbe = useCallback(
		(
			providerId: CommercialTranslateProviderId,
			configOverride?: TranslateProviderConfig,
		) => {
			const config = configOverride ?? getProviderConfig(providerId);
			if (!isCommercialProviderConfigured(providerId, config)) {
				setCommercialProbeMap((prev) => ({ ...prev, [providerId]: "idle" }));
				return;
			}

			commercialProbeAbortRef.current[providerId]?.abort();
			const ac = new AbortController();
			commercialProbeAbortRef.current[providerId] = ac;
			setCommercialProbeMap((prev) => ({
				...prev,
				[providerId]: "probing",
			}));

			void probeCommercialMtProvider(providerId, {
				config,
				signal: ac.signal,
			})
				.then((ok) => {
					if (ac.signal.aborted) return;
					setCommercialProbeMap((prev) => ({
						...prev,
						[providerId]: ok ? "ok" : "fail",
					}));
				})
				.catch(() => {
					if (ac.signal.aborted) return;
					setCommercialProbeMap((prev) => ({
						...prev,
						[providerId]: "fail",
					}));
				})
				.finally(() => {
					if (commercialProbeAbortRef.current[providerId] === ac) {
						delete commercialProbeAbortRef.current[providerId];
					}
				});
		},
		[getProviderConfig],
	);

	/** Confirm: persist drafts (key kept secret by Host), mask UI, then probe. */
	const confirmCommercialProvider = useCallback(
		async (providerId: CommercialTranslateProviderId) => {
			const stored = getProviderConfig(providerId);
			const draft = configDrafts[providerId];
			const draftOrStored = resolveApiKeyDraft(draft?.apiKey, stored.apiKey);
			// Retype → new plaintext; still showing mask → send mask so Host merge keeps secret.
			const toSave: TranslateProviderConfig = {
				...stored,
				...draft,
				apiKey: draftOrStored,
			};
			if (providerId === "openaiCompatible") {
				const issue = extraRequestBodyIssue(toSave.extraRequestBody);
				if (issue) {
					// The field is collapsed by default; reveal it before the toast.
					setAdvancedOpen(true);
					notifyError(t(`translate.providerConfig.extraRequestBody.${issue}`));
					return;
				}
			}
			if (!isCommercialProviderConfigured(providerId, toSave)) {
				setCommercialProbeMap((prev) => ({ ...prev, [providerId]: "idle" }));
				return;
			}

			const displayMask = isSecretMask(toSave.apiKey)
				? toSave.apiKey
				: maskSecret(toSave.apiKey);
			const nextTranslate = {
				...tr,
				providerConfigs: {
					...tr.providerConfigs,
					[providerId]: toSave,
				},
			};
			const maskedCfg: TranslateProviderConfig = {
				...toSave,
				apiKey: displayMask,
			};

			setConfigDrafts((prev) => {
				const next = { ...prev };
				delete next[providerId];
				return next;
			});

			try {
				// Write real key (or mask-merge) to Host before probe.
				await saveSettingsAsync({
					...settings,
					translate: nextTranslate,
				});
			} catch {
				// Still try probe / mask UI below.
			}

			// React state shows same-length `*` only; second save merges mask → keep secret.
			patch({
				translate: {
					...nextTranslate,
					providerConfigs: {
						...nextTranslate.providerConfigs,
						[providerId]: maskedCfg,
					},
				},
			});

			runCommercialProbe(providerId, maskedCfg);
		},
		[
			configDrafts,
			getProviderConfig,
			patch,
			runCommercialProbe,
			settings,
			tr,
			t,
		],
	);

	/** Probe configured commercial engines when the default-service Select opens. */
	const runConfiguredCommercialProbes = useCallback(() => {
		if (!isTauri()) return;
		for (const id of COMMERCIAL_MT_PROVIDER_IDS) {
			if (isCommercialProviderConfigured(id, getProviderConfig(id))) {
				runCommercialProbe(id);
			}
		}
	}, [getProviderConfig, runCommercialProbe]);

	useEffect(() => {
		return () => {
			probeAbortRef.current?.abort();
			for (const ac of Object.values(commercialProbeAbortRef.current)) {
				ac?.abort();
			}
		};
	}, []);

	return (
		<>
			<PageTitle title={t("translate.title")} />
			<SettingsGroup>
				<SettingsRow label={t("translate.provider.label")}>
					<Select
						value={tr.provider}
						onValueChange={(v) =>
							patchTranslate({ provider: v as TranslateProviderId })
						}
						onOpenChange={(open) => {
							if (!open) return;
							runFreeMtProbe();
							runConfiguredCommercialProbes();
						}}
					>
						<SelectTrigger size="sm" className="min-w-[200px] max-w-[280px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent className="max-h-72">
							{providers.map((s) => {
								const status: FreeMtProbeStatus | undefined = isFreeMtProvider(
									s.id,
								)
									? (probeMap[s.id] ?? "idle")
									: isCommercialTranslateProvider(s.id)
										? (commercialProbeMap[s.id] ?? "idle")
										: undefined;
								const statusLabel =
									status != null ? t(PROBE_LABEL_KEYS[status]) : null;
								return (
									<SelectItem key={s.id} value={s.id}>
										<span className="flex min-w-0 items-center gap-1.5">
											{status != null && statusLabel != null ? (
												<ProviderStatusDot kind={status} label={statusLabel} />
											) : null}
											<span className="truncate">
												{providerOptionLabel(s.id, s.nameKey)}
											</span>
										</span>
									</SelectItem>
								);
							})}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow label={t("translate.targetLang.label")}>
					<Select
						value={tr.targetLang}
						onValueChange={(v) =>
							patchTranslate({ targetLang: v as TranslateTargetLang })
						}
					>
						<SelectTrigger size="sm" className="min-w-[160px] max-w-[220px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="ui">{t("translate.targetLang.ui")}</SelectItem>
							<SelectItem value="en">{t("translate.targetLang.en")}</SelectItem>
							<SelectItem value="zh-CN">
								{t("translate.targetLang.zhCN")}
							</SelectItem>
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow
					label={t("translate.dictionaryMode.label")}
					description={
						tr.dictionary.mode === "auto"
							? undefined
							: t(`translate.dictionaryMode.${tr.dictionary.mode}Description`)
					}
				>
					<Select
						value={tr.dictionary.mode}
						onValueChange={(value) =>
							patchTranslate({
								dictionary: {
									mode:
										value === "off" || value === "offline-first"
											? value
											: "auto",
								},
							})
						}
					>
						<SelectTrigger size="sm" className="min-w-[160px] max-w-[220px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{(["auto", "offline-first", "off"] as const).map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`translate.dictionaryMode.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow
					label={t("translate.alwaysShowCard.label")}
					htmlFor="translate-always-show-card"
				>
					<Switch
						id="translate-always-show-card"
						checked={tr.alwaysShowTranslateCard}
						onCheckedChange={(v) =>
							patchTranslate({ alwaysShowTranslateCard: v })
						}
					/>
				</SettingsRow>
			</SettingsGroup>

			<SettingsSectionLabel className="mt-4">
				{t("translate.reader.section")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow
					label={t("translate.reader.label")}
					description={t("translate.reader.description")}
					htmlFor="translate-bilingual"
				>
					<Switch
						id="translate-bilingual"
						checked={tr.keepOriginalInPdfTranslation}
						onCheckedChange={(value) =>
							patchTranslate({ keepOriginalInPdfTranslation: value })
						}
					/>
				</SettingsRow>
				{tr.keepOriginalInPdfTranslation && (
					<SettingsRow
						label={t("translate.reader.color")}
						htmlFor="translate-background"
					>
						<div className="flex flex-wrap items-center justify-end gap-2">
							{["#D9EBE2", "#F6E5CC", "#37354E"].map((color) => (
								<button
									key={color}
									type="button"
									className="size-5 cursor-pointer rounded-full border border-black/10 ring-offset-2 ring-offset-background aria-pressed:ring-2 aria-pressed:ring-primary dark:border-white/20"
									aria-label={color}
									aria-pressed={tr.pdfTranslationBackground === color}
									style={{ background: color }}
									onClick={() =>
										patchTranslate({ pdfTranslationBackground: color })
									}
								/>
							))}
							<label className="relative inline-flex h-8 cursor-pointer items-center gap-2 rounded-lg border px-2 text-xs tabular-nums focus-within:ring-2 focus-within:ring-ring">
								<span
									aria-hidden
									className="size-4 rounded-full border"
									style={{
										background:
											tr.pdfTranslationBackground ??
											"linear-gradient(135deg,#F1F5FB 25%,#F1EBCF 25% 50%,#D6E5C4 50% 75%,#303642 75%)",
									}}
								/>
								{tr.pdfTranslationBackground ?? t("translate.reader.auto")}
								<input
									type="color"
									aria-label={t("translate.reader.color")}
									id="translate-background"
									className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
									value={
										readerColors("white", tr.pdfTranslationBackground)
											.background
									}
									onChange={(event) =>
										patchTranslate({
											pdfTranslationBackground:
												event.currentTarget.value.toUpperCase(),
										})
									}
								/>
							</label>
							<Button
								variant="ghost"
								size="xs"
								disabled={!tr.pdfTranslationBackground}
								onClick={() =>
									patchTranslate({ pdfTranslationBackground: null })
								}
							>
								<RotateCcw aria-hidden data-icon="inline-start" />
								{t("translate.reader.reset")}
							</Button>
						</div>
					</SettingsRow>
				)}
			</SettingsGroup>

			<SettingsSectionLabel className="mt-4">
				{t("translate.autoTranslation.section")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow
					label={t("translate.autoSelection.label")}
					htmlFor="translate-auto-selection"
				>
					<Switch
						id="translate-auto-selection"
						checked={tr.autoTranslateSelection}
						onCheckedChange={(v) =>
							patchTranslate({ autoTranslateSelection: v })
						}
					/>
				</SettingsRow>
				<SettingsRow
					label={t("translate.autoImport.label")}
					htmlFor="translate-auto-import"
				>
					<Switch
						id="translate-auto-import"
						checked={tr.autoTranslateImport}
						onCheckedChange={(v) => patchTranslate({ autoTranslateImport: v })}
					/>
				</SettingsRow>
				{tr.autoTranslateImport ? (
					<SettingsRow
						label={t("translate.autoImport.concurrency.label")}
						htmlFor="translate-auto-import-concurrency"
					>
						<Input
							id="translate-auto-import-concurrency"
							type="number"
							min={1}
							max={HOST_SETTINGS.maxImportConcurrency}
							className="h-8 w-24"
							defaultValue={tr.autoTranslateImportConcurrency}
							onBlur={(e) => {
								const parsed = Number(e.currentTarget.value);
								const next = Number.isFinite(parsed)
									? Math.min(
											HOST_SETTINGS.maxImportConcurrency,
											Math.max(1, Math.round(parsed)),
										)
									: DEFAULT_TRANSLATE_SETTINGS.autoTranslateImportConcurrency;
								e.currentTarget.value = String(next);
								if (next !== tr.autoTranslateImportConcurrency) {
									patchTranslate({ autoTranslateImportConcurrency: next });
								}
							}}
						/>
					</SettingsRow>
				) : null}
			</SettingsGroup>

			<div className="mb-5">
				<div className="mb-2 flex items-center justify-between gap-2">
					<SettingsSectionLabel className="mb-0">
						<span className="flex items-center gap-1">
							{t("translate.cache.section")}
							<Tooltip>
								<TooltipTrigger asChild>
									<button
										type="button"
										aria-label={t("translate.cache.tip")}
										className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
									>
										<Info className="size-3.5" aria-hidden />
									</button>
								</TooltipTrigger>
								<TooltipContent className="max-w-64">
									{t("translate.cache.tip")}
								</TooltipContent>
							</Tooltip>
						</span>
					</SettingsSectionLabel>
					<Button
						type="button"
						variant="outline"
						size="xs"
						disabled={
							tr.cacheReflowIr === DEFAULT_TRANSLATE_SETTINGS.cacheReflowIr &&
							tr.cacheReflowFinal ===
								DEFAULT_TRANSLATE_SETTINGS.cacheReflowFinal
						}
						onClick={() =>
							patchTranslate({
								cacheReflowIr: DEFAULT_TRANSLATE_SETTINGS.cacheReflowIr,
								cacheReflowFinal: DEFAULT_TRANSLATE_SETTINGS.cacheReflowFinal,
							})
						}
					>
						<RotateCcw aria-hidden data-icon="inline-start" />
						{t("translate.cache.reset")}
					</Button>
				</div>
				<SettingsGroup>
					<SettingsRow label={t("translate.cache.dictionary.label")}>
						<Button
							size="sm"
							variant="outline"
							disabled={dictionaryCacheState === "clearing"}
							onClick={() => void clearLookupCache()}
						>
							{dictionaryCacheState === "cleared" ? (
								<Check className="size-3.5" />
							) : (
								<Trash2 className="size-3.5" />
							)}
							{t(
								dictionaryCacheState === "cleared"
									? "translate.cache.dictionary.cleared"
									: "translate.cache.dictionary.clear",
							)}
						</Button>
					</SettingsRow>
					<SettingsRow
						label={t("translate.cache.ir.label")}
						htmlFor="translate-cache-ir"
					>
						<Switch
							id="translate-cache-ir"
							checked={tr.cacheReflowIr}
							onCheckedChange={(v) => patchTranslate({ cacheReflowIr: v })}
						/>
					</SettingsRow>
					<SettingsRow
						label={t("translate.cache.final.label")}
						htmlFor="translate-cache-final"
					>
						<Switch
							id="translate-cache-final"
							checked={tr.cacheReflowFinal}
							onCheckedChange={(v) => patchTranslate({ cacheReflowFinal: v })}
						/>
					</SettingsRow>
				</SettingsGroup>
			</div>

			<div className="mb-5">
				<SettingsSectionLabel>
					{t("translate.providerConfig.section")}
				</SettingsSectionLabel>
				<div className="grid gap-2">
					{API_SERVICE_PROVIDER_IDS.map((id) => {
						const cfg = getProviderConfig(id);
						const draft = configDrafts[id];
						const draftKey = draft?.apiKey;
						const displayApiKey =
							draftKey !== undefined
								? draftKey
								: hasSecret(cfg.apiKey)
									? isSecretMask(cfg.apiKey)
										? cfg.apiKey
										: maskSecret(cfg.apiKey)
									: "";
						const effectiveCfg: TranslateProviderConfig = {
							...cfg,
							...draft,
							apiKey: resolveApiKeyDraft(draftKey, cfg.apiKey),
						};
						const configured = isCommercialProviderConfigured(id, effectiveCfg);
						const status = commercialProbeMap[id] ?? "idle";
						const statusKind: ProviderStatusKind = configured
							? status
							: "unconfigured";
						const statusLabel = configured
							? t(PROBE_LABEL_KEYS[status])
							: t("translate.providerConfig.notConfigured");
						const inputPrefix = `translate-provider-${id}`;
						const docsUrl = resolveCommercialMtDocsUrl(
							id,
							effectiveCfg.baseUrl,
						);
						return (
							<ProviderCard key={id}>
								<ProviderCardHeader
									left={
										<>
											<ProviderStatusDot
												kind={statusKind}
												label={statusLabel}
											/>
											<p className="min-w-0 truncate font-medium text-sm">
												{t(
													`translate.provider.${id}` as "translate.provider.tencenttransmart",
												)}
											</p>
											<Tooltip>
												<TooltipTrigger asChild>
													<Button
														type="button"
														variant="link"
														size="xs"
														className="-ml-1.5 h-auto shrink-0 px-1.5 text-primary"
														onClick={() => openExternalUrl(docsUrl)}
													>
														<ExternalLink
															data-icon="inline-start"
															className="size-3"
														/>
														{t("translate.providerConfig.openDocsLabel")}
													</Button>
												</TooltipTrigger>
												<TooltipContent>{docsUrl}</TooltipContent>
											</Tooltip>
										</>
									}
									right={
										<Button
											type="button"
											variant="outline"
											size="xs"
											disabled={!configured || status === "probing"}
											onClick={() => void confirmCommercialProvider(id)}
										>
											{t("translate.providerConfig.confirm")}
										</Button>
									}
								/>

								<div className="grid gap-1.5">
									<ProviderFieldRow
										label={t("translate.providerConfig.apiKey.label")}
										htmlFor={`${inputPrefix}-api-key`}
									>
										<Input
											id={`${inputPrefix}-api-key`}
											type="password"
											value={displayApiKey}
											onChange={(e) => {
												const next = e.target.value;
												const shownMask =
													draftKey === undefined && hasSecret(cfg.apiKey)
														? isSecretMask(cfg.apiKey)
															? cfg.apiKey
															: maskSecret(cfg.apiKey)
														: null;
												// Typing over the mask starts a fresh draft (not mask + chars).
												if (
													shownMask != null &&
													(next === shownMask || next.startsWith(shownMask))
												) {
													const stripped = next.startsWith(shownMask)
														? next.slice(shownMask.length)
														: next;
													setDraftField(id, { apiKey: stripped });
													return;
												}
												setDraftField(id, { apiKey: next });
											}}
											onFocus={(e) => {
												// Select mask so the next keystroke replaces it entirely.
												if (draftKey === undefined && hasSecret(cfg.apiKey)) {
													e.currentTarget.select();
												}
											}}
											placeholder={t(
												"translate.providerConfig.apiKey.placeholder",
											)}
											className={PROVIDER_INPUT_CLASS}
											spellCheck={false}
											autoComplete="off"
										/>
									</ProviderFieldRow>
									<ProviderFieldRow
										label={t("translate.providerConfig.baseUrl.label")}
										htmlFor={`${inputPrefix}-base-url`}
									>
										{id === "openaiCompatible" ? (
											<TranslateBaseUrlInput
												id={`${inputPrefix}-base-url`}
												value={effectiveCfg.baseUrl}
												onChange={(value) =>
													setDraftField(id, { baseUrl: value })
												}
												onBlur={() => {
													const trimmed = effectiveCfg.baseUrl
														.trim()
														.replace(/\/+$/, "");
													if (trimmed !== effectiveCfg.baseUrl) {
														setDraftField(id, { baseUrl: trimmed });
													}
												}}
												onSelectPreset={(preset) => {
													setDraftField(
														id,
														applyOpenAiCompatibleTranslatePreset(
															preset,
															effectiveCfg.model,
														),
													);
													setCommercialProbeMap((prev) => ({
														...prev,
														[id]: "idle",
													}));
												}}
												placeholder={COMMERCIAL_MT_DEFAULT_BASE_URLS[id]}
												className="min-w-0 flex-1"
												inputClassName={PROVIDER_INPUT_CLASS}
											/>
										) : (
											<Input
												id={`${inputPrefix}-base-url`}
												value={effectiveCfg.baseUrl}
												onChange={(e) =>
													setDraftField(id, { baseUrl: e.target.value })
												}
												onBlur={() => {
													const trimmed = effectiveCfg.baseUrl
														.trim()
														.replace(/\/+$/, "");
													if (trimmed !== effectiveCfg.baseUrl) {
														setDraftField(id, { baseUrl: trimmed });
													}
												}}
												placeholder={COMMERCIAL_MT_DEFAULT_BASE_URLS[id]}
												className={PROVIDER_INPUT_CLASS}
												spellCheck={false}
												autoComplete="off"
											/>
										)}
									</ProviderFieldRow>
									{id === "openaiCompatible" ? (
										<>
											<ProviderFieldRow
												label={t("translate.providerConfig.model.label")}
												htmlFor={`${inputPrefix}-model`}
											>
												<Input
													id={`${inputPrefix}-model`}
													value={effectiveCfg.model}
													onChange={(e) =>
														setDraftField(id, {
															model: e.target.value,
														})
													}
													placeholder={t(
														"translate.providerConfig.model.placeholder",
													)}
													className={PROVIDER_INPUT_CLASS}
													spellCheck={false}
													autoComplete="off"
												/>
											</ProviderFieldRow>
											<Collapsible
												open={advancedOpen}
												onOpenChange={setAdvancedOpen}
											>
												<CollapsibleTrigger asChild>
													<button
														type="button"
														className="flex items-center gap-1 text-muted-foreground text-xs outline-none transition-colors hover:text-foreground"
														aria-label={t("translate.providerConfig.advanced")}
													>
														<ChevronRight
															className={cn(
																"size-3.5 transition-transform",
																advancedOpen && "rotate-90",
															)}
														/>
														{t("translate.providerConfig.advanced")}
													</button>
												</CollapsibleTrigger>
												<CollapsibleContent className="space-y-2 pt-1">
													<ProviderFieldRow
														label={t(
															"translate.providerConfig.concurrency.label",
														)}
														htmlFor={`${inputPrefix}-concurrency`}
													>
														<Select
															value={String(effectiveCfg.concurrency)}
															onValueChange={(value) =>
																setDraftField(id, {
																	concurrency: Number(value),
																})
															}
														>
															<SelectTrigger
																id={`${inputPrefix}-concurrency`}
																size="sm"
																className="h-8 w-24 text-xs"
															>
																<SelectValue />
															</SelectTrigger>
															<SelectContent>
																{TRANSLATE_CONCURRENCY_CHOICES.map((value) => (
																	<SelectItem key={value} value={String(value)}>
																		{value}
																	</SelectItem>
																))}
															</SelectContent>
														</Select>
													</ProviderFieldRow>
													<ProviderFieldRow
														label={t(
															"translate.providerConfig.extraRequestBody.label",
														)}
														htmlFor={`${inputPrefix}-extra-request-body`}
													>
														<Textarea
															id={`${inputPrefix}-extra-request-body`}
															value={effectiveCfg.extraRequestBody ?? ""}
															onChange={(e) =>
																setDraftField(id, {
																	extraRequestBody: e.target.value,
																})
															}
															placeholder={'{ "temperature": 0.2 }'}
															className="min-h-24 min-w-0 flex-1 font-mono text-xs"
															spellCheck={false}
															autoComplete="off"
															aria-invalid={
																extraRequestBodyIssue(
																	effectiveCfg.extraRequestBody,
																) !== null
															}
														/>
													</ProviderFieldRow>
												</CollapsibleContent>
											</Collapsible>
										</>
									) : null}
								</div>
							</ProviderCard>
						);
					})}
				</div>
			</div>

			<div className="mb-5">
				<div className="mb-2 flex items-center justify-between gap-2">
					<SettingsSectionLabel className="mb-0">
						{t("translate.customPrompt.label")}
					</SettingsSectionLabel>
					<div className="flex items-center gap-1.5">
						<Button
							type="button"
							variant="outline"
							size="xs"
							disabled={
								systemDraft.trim() === DEFAULT_TRANSLATE_PROMPT_TEMPLATE
							}
							onClick={() => {
								setSystemError(null);
								setSystemDraft(DEFAULT_TRANSLATE_PROMPT_TEMPLATE);
								patchTranslate({
									customSystem: DEFAULT_TRANSLATE_PROMPT_TEMPLATE,
									customPrompt: "",
								});
							}}
						>
							{t("translate.customPrompt.seed")}
						</Button>
						<Button
							type="button"
							variant="outline"
							size="xs"
							disabled={
								!tr.customPrompt &&
								!tr.customSystem &&
								!tr.customUser &&
								!systemDraft.trim() &&
								!userDraft.trim()
							}
							onClick={() => {
								setSystemError(null);
								setUserError(null);
								setSystemDraft("");
								setUserDraft("");
								patchTranslate({
									customPrompt: "",
									customSystem: "",
									customUser: "",
								});
							}}
						>
							{t("translate.customPrompt.reset")}
						</Button>
					</div>
				</div>
				<SettingsGroup>
					<div className="flex flex-col gap-3 px-3.5 py-2.5">
						<label
							className="flex flex-col gap-1.5"
							htmlFor="translate-custom-system"
						>
							<span className="text-muted-foreground text-xs">
								{t("translate.customPrompt.systemLabel")}
							</span>
							<Textarea
								id="translate-custom-system"
								value={systemDraft}
								onChange={(e) => {
									setSystemDraft(
										e.target.value.slice(0, HOST_SETTINGS.maxTemplateChars),
									);
									setSystemError(null);
								}}
								onBlur={() => {
									const trimmed = systemDraft
										.trim()
										.slice(0, HOST_SETTINGS.maxTemplateChars);
									const issue = translateSystemTemplateIssue(trimmed);
									if (issue?.kind === "unknown") {
										setSystemError(
											t("translate.customPrompt.unknownPlaceholder", {
												name: issue.names.join(", "),
											}),
										);
										return;
									}
									setSystemError(null);
									setSystemDraft(trimmed);
									const stored = tr.customSystem || tr.customPrompt;
									// Leave an untouched legacy customPrompt in place.
									// Editing it, or saving a customSystem, clears the legacy field.
									if (
										trimmed === stored &&
										(!tr.customPrompt || !tr.customSystem)
									) {
										return;
									}
									patchTranslate({
										customSystem: trimmed,
										customPrompt: "",
									});
								}}
								placeholder={t("translate.customPrompt.systemPlaceholder")}
								rows={5}
								aria-invalid={systemError ? true : undefined}
								className="min-h-[110px] resize-y font-mono text-xs placeholder:text-muted-foreground/50"
								spellCheck={true}
							/>
							{systemError ? (
								<p className="text-destructive text-xs" role="alert">
									{systemError}
								</p>
							) : null}
						</label>
						<label
							className="flex flex-col gap-1.5"
							htmlFor="translate-custom-user"
						>
							<span className="text-muted-foreground text-xs">
								{t("translate.customPrompt.userLabel")}
							</span>
							<Textarea
								id="translate-custom-user"
								value={userDraft}
								onChange={(e) => {
									setUserDraft(
										e.target.value.slice(0, HOST_SETTINGS.maxTemplateChars),
									);
									setUserError(null);
								}}
								onBlur={() => {
									const trimmed = userDraft
										.trim()
										.slice(0, HOST_SETTINGS.maxTemplateChars);
									const issue = translateUserTemplateIssue(trimmed);
									if (issue?.kind === "unknown") {
										setUserError(
											t("translate.customPrompt.unknownPlaceholder", {
												name: issue.names.join(", "),
											}),
										);
										return;
									}
									if (issue?.kind === "missingText") {
										setUserError(t("translate.customPrompt.userNeedsText"));
										return;
									}
									setUserError(null);
									setUserDraft(trimmed);
									if (trimmed === tr.customUser) return;
									patchTranslate({ customUser: trimmed });
								}}
								placeholder={t("translate.customPrompt.userPlaceholder")}
								rows={3}
								aria-invalid={userError ? true : undefined}
								className="min-h-[72px] resize-y font-mono text-xs placeholder:text-muted-foreground/50"
								spellCheck={true}
							/>
							{userError ? (
								<p className="text-destructive text-xs" role="alert">
									{userError}
								</p>
							) : null}
						</label>
					</div>
				</SettingsGroup>
			</div>

			{showAgent && (
				<>
					<SettingsGroup>
						{agentModelCatalog.availableAgents.length === 0 && isTauri() ? (
							<div className="flex flex-col gap-2 px-3.5 py-2.5">
								<p className="text-muted-foreground text-xs leading-relaxed">
									{t("translate.agentId.empty")}
								</p>
								{onOpenAgentSettings && (
									<Button
										type="button"
										variant="outline"
										size="sm"
										className="w-fit"
										onClick={onOpenAgentSettings}
									>
										{t("translate.agentId.openAgentSettings")}
									</Button>
								)}
							</div>
						) : !isTauri() ? (
							<div className="px-3.5 py-2.5 text-muted-foreground text-xs">
								{t("agent.desktopOnly")}
							</div>
						) : (
							<AgentModelSelects
								value={agentModelValue}
								onChange={onAgentModelChange}
								agentSelectValue={agentModelCatalog.agentSelectValue}
								modelSelectValue={agentModelCatalog.modelSelectValue}
								availableAgents={agentModelCatalog.availableAgents}
								defaultAgent={agentModelCatalog.defaultAgent}
								models={agentModelCatalog.models}
								agentLabel={t("translate.agentId.label")}
								modelLabel={t("translate.modelId.label")}
								followDefaultLabel={t("translate.agentId.followDefault")}
								followDefaultNamedLabel={(name) =>
									t("translate.agentId.followDefaultNamed", { name })
								}
								followModelLabel={t("translate.modelId.followAgent")}
							/>
						)}
					</SettingsGroup>
					{agentModelCatalog.availableAgents.length > 0 &&
					agentModelCatalog.models.length === 0 ? (
						<p className="mb-3 px-0.5 text-muted-foreground text-xs leading-relaxed">
							{t("translate.modelId.needWarm")}
						</p>
					) : null}
				</>
			)}
		</>
	);
}
