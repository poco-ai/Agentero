import {
	ChevronRight,
	Loader2,
	Plus,
	RefreshCw,
	Trash2,
	X,
} from "lucide-react";
import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { onAuthenticated, onSignedOut } from "tauri-plugin-better-auth/client";
import { AgentLogo } from "@/components/agent/agent-logo";
import { StatusDot } from "@/components/settings/status-dot";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	commands,
	type HarnessPresetDto,
	type HarnessSettingsDto,
	type HarnessSettingsPatch_Deserialize as HarnessSettingsPatch,
} from "@/generated/bindings";
import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { clearModelCatalog, clearModelPref, saveModelPref } from "@/lib/agent";
import { errorText } from "@/lib/core/error";
import { hasSecret, isSecretMask, maskSecret } from "@/lib/core/secret-mask";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { isTauri } from "@/lib/platform/tauri";
import { loadSettings, saveSettings } from "@/lib/settings";

const PROVIDER_CATEGORIES = [
	"cloud",
	"international",
	"china",
	"local",
	"custom",
] as const;

const WIRE_PROTOCOLS = [
	"openai-chat",
	"openai-responses",
	"anthropic",
	"gemini",
] as const;

type WireProtocol = (typeof WIRE_PROTOCOLS)[number];

function makeCustomProviderId(name: string, existingIds: Set<string>): string {
	const asciiSlug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	const base = asciiSlug
		? `custom-${asciiSlug}`
		: `custom-${Date.now().toString(36)}`;
	if (!existingIds.has(base)) return base;
	let suffix = 2;
	while (existingIds.has(`${base}-${suffix}`)) {
		suffix += 1;
	}
	return `${base}-${suffix}`;
}

export function AgenteroAgentRow({ onChanged }: { onChanged?: () => void }) {
	const { t } = useTranslation("settings");
	const [data, setData] = useState<HarnessSettingsDto | null>(null);
	const [busy, setBusy] = useState(false);
	const [refreshingCredits, setRefreshingCredits] = useState(false);
	const [keyDraft, setKeyDraft] = useState<string | null>(null);
	const [modelDraft, setModelDraft] = useState<string | null>(null);
	const [urlDraft, setUrlDraft] = useState<string | null>(null);
	const [endpointOpen, setEndpointOpen] = useState(false);
	const [addingCustom, setAddingCustom] = useState(false);
	const [customName, setCustomName] = useState("");
	const [customProtocol, setCustomProtocol] =
		useState<WireProtocol>("openai-chat");
	const [customBaseUrl, setCustomBaseUrl] = useState("");
	const [customApiKey, setCustomApiKey] = useState("");
	const [customModel, setCustomModel] = useState("");
	const [models, setModels] = useState<string[]>([]);
	const [loadingModels, setLoadingModels] = useState(false);
	const patchSeqRef = useRef(0);
	const cloudMigratedRef = useRef(false);
	const modelListId = useId();
	const customNameId = useId();
	const customBaseUrlId = useId();
	const customModelId = useId();
	const customApiKeyId = useId();

	const fetchModels = useCallback(async (manual: boolean) => {
		if (!isTauri()) return;
		setLoadingModels(true);
		try {
			const list = await callCommand(() => commands.agentHarnessListModels());
			setModels(list);
		} catch (error) {
			if (manual) {
				notifyError(errorText(error));
			}
		} finally {
			setLoadingModels(false);
		}
	}, []);

	const load = useCallback(async () => {
		if (!isTauri()) return;
		const seq = patchSeqRef.current;
		try {
			const res = await callCommand(() => commands.agentHarnessSettingsGet());
			if (seq !== patchSeqRef.current) return;
			setData(res);
			if (accountSurfaceEnabled || res.provider !== "agentero") {
				void fetchModels(false);
			}
		} catch (error) {
			notifyError(errorText(error));
		}
	}, [fetchModels]);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		if (!accountSurfaceEnabled || !isTauri()) return;
		const stops = [
			onAuthenticated(() => {
				void load();
			}),
			onSignedOut(() => {
				void load();
			}),
		];
		return () => {
			for (const stop of stops) {
				void stop.then((unlisten) => unlisten()).catch(() => {});
			}
		};
	}, [load]);

	const commitPatch = useCallback(
		async (patch: HarnessSettingsPatch): Promise<boolean> => {
			if (!isTauri()) return false;
			const seq = ++patchSeqRef.current;
			setBusy(true);
			try {
				const res = await callCommand(() =>
					commands.agentHarnessSettingsSet(patch),
				);
				if (seq !== patchSeqRef.current) return false;
				setData(res);
				if (patch.apiKey != null) setKeyDraft(null);
				if (patch.providerModel != null || patch.model != null) {
					setModelDraft(null);
				}
				if (patch.baseUrl != null) setUrlDraft(null);
				const providerMutated =
					patch.provider != null || patch.deleteProvider != null;
				const modelMutated =
					providerMutated ||
					patch.providerModel != null ||
					patch.model != null ||
					patch.protocol != null;
				if (modelMutated) {
					clearModelCatalog("builtin-agentero");
					const nextProviderCfg = res.providers[res.provider];
					const nextModel =
						nextProviderCfg?.model?.trim() || res.model.trim() || "";
					if (nextModel) {
						saveModelPref("builtin-agentero", nextModel);
					} else {
						clearModelPref("builtin-agentero");
					}
				}
				if (providerMutated) {
					const appSettings = loadSettings();
					const pdfAsk = appSettings.pdfAsk;
					if (
						(!pdfAsk.agentId || pdfAsk.agentId === "builtin-agentero") &&
						pdfAsk.modelId
					) {
						saveSettings({
							...appSettings,
							pdfAsk: { ...pdfAsk, modelId: "" },
						});
					}
				}
				if (
					providerMutated ||
					patch.apiKey != null ||
					patch.baseUrl != null ||
					patch.protocol != null
				) {
					void fetchModels(false);
				}
				onChanged?.();
				return true;
			} catch (error) {
				if (seq === patchSeqRef.current) {
					notifyError(errorText(error));
				}
				return false;
			} finally {
				if (seq === patchSeqRef.current) {
					setBusy(false);
				}
			}
		},
		[fetchModels, onChanged],
	);

	// Desktop builds hide account login and Credits; migrate a default or leftover
	// "agentero" cloud selection onto a local BYOK provider once on mount.
	useEffect(() => {
		if (
			accountSurfaceEnabled ||
			!data ||
			data.provider !== "agentero" ||
			cloudMigratedRef.current
		) {
			return;
		}
		cloudMigratedRef.current = true;
		const visible = data.presets.filter((p) => p.category !== "cloud");
		const target =
			visible.find((p) => p.hasApiKey)?.id ??
			visible.find((p) => p.id === "openai")?.id ??
			visible[0]?.id ??
			"openai";
		void commitPatch({ provider: target });
	}, [commitPatch, data]);

	const refreshCredits = useCallback(async () => {
		if (!accountSurfaceEnabled || !isTauri()) return;
		setRefreshingCredits(true);
		try {
			const res = await callCommand(() =>
				commands.agentHarnessRefreshCredits(),
			);
			setData(res);
			void fetchModels(false);
			onChanged?.();
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setRefreshingCredits(false);
		}
	}, [fetchModels, onChanged]);

	const visiblePresets = useMemo(() => {
		if (!data) return [];
		return data.presets.filter(
			(p) => p.category !== "cloud" || accountSurfaceEnabled,
		);
	}, [data]);

	const groupedPresets = useMemo(() => {
		const byCategory = new Map<string, HarnessPresetDto[]>();
		for (const p of visiblePresets) {
			const cat = p.category || "custom";
			const list = byCategory.get(cat);
			if (list) {
				list.push(p);
			} else {
				byCategory.set(cat, [p]);
			}
		}
		const groups: {
			category: (typeof PROVIDER_CATEGORIES)[number];
			items: HarnessPresetDto[];
		}[] = [];
		for (const category of PROVIDER_CATEGORIES) {
			const items = byCategory.get(category);
			if (items && items.length > 0) {
				groups.push({ category, items });
			}
		}
		return groups;
	}, [visiblePresets]);

	if (!data) return null;

	const rawProviderId =
		data.provider || (accountSurfaceEnabled ? "agentero" : "openai");
	const isHiddenCloud = !accountSurfaceEnabled && rawProviderId === "agentero";
	const fallbackByokId =
		visiblePresets.find((p) => p.hasApiKey)?.id ??
		visiblePresets.find((p) => p.id === "openai")?.id ??
		visiblePresets[0]?.id ??
		"openai";
	const providerId = isHiddenCloud ? fallbackByokId : rawProviderId;

	const preset = visiblePresets.find((p) => p.id === providerId);
	const providerCfg = data.providers[providerId] ?? {
		apiKey: "",
		baseUrl: "",
		model: "",
		protocol: "",
		displayName: "",
		isCustom: false,
	};
	const isCustomProvider = preset?.isCustom ?? providerCfg.isCustom;
	const isLocalPreset = preset?.category === "local";
	const isCredits = accountSurfaceEnabled && providerId === "agentero";
	const savedKey = providerCfg.apiKey;
	const hasSavedKey = hasSecret(savedKey);
	const shownMask = hasSavedKey
		? isSecretMask(savedKey)
			? savedKey.trim()
			: maskSecret(savedKey)
		: null;

	const requiresKey = preset?.requiresApiKey ?? !isLocalPreset;
	const ready = isCredits
		? data.creditsProvisioned || hasSavedKey
		: !requiresKey || hasSavedKey;

	const statusLabel = isCredits
		? ready
			? t("agent.harness.statusCreditsReady")
			: data.accountSignedIn
				? t("agent.harness.statusCreditsUnavailable")
				: t("agent.harness.statusSignInRequired")
		: ready
			? !requiresKey && !hasSavedKey
				? t("agent.harness.statusLocalReady")
				: t("agent.harness.statusReady")
			: t("agent.harness.statusMissingKey");

	const statusTone = ready
		? "ok"
		: isCredits && data.accountSignedIn
			? "warn"
			: "idle";

	const currentModel = providerCfg.model || data.model || "";
	const defaultModelHint = isCredits
		? data.creditsDefaultModel || preset?.defaultModel || ""
		: preset?.defaultModel || "";

	const modelSuggestions: string[] = [];
	if (defaultModelHint) {
		modelSuggestions.push(defaultModelHint);
	}
	for (const m of models) {
		if (m && !modelSuggestions.includes(m)) {
			modelSuggestions.push(m);
		}
	}

	const dirty =
		(keyDraft !== null && keyDraft !== (shownMask ?? "")) ||
		(modelDraft !== null && modelDraft !== currentModel) ||
		(urlDraft !== null && urlDraft !== providerCfg.baseUrl);

	const saveDrafts = () => {
		const patch: HarnessSettingsPatch = {
			provider: isHiddenCloud ? providerId : null,
			providerId,
			apiKey: keyDraft,
			baseUrl: urlDraft,
			providerModel: modelDraft,
		};
		void commitPatch(patch);
	};

	const resetCustomForm = () => {
		setCustomName("");
		setCustomProtocol("openai-chat");
		setCustomBaseUrl("");
		setCustomApiKey("");
		setCustomModel("");
	};

	const submitCustomProvider = async () => {
		const name = customName.trim();
		const baseUrl = customBaseUrl.trim();
		if (!name || !baseUrl) return;
		const existing = new Set<string>([
			...data.presets.map((p) => p.id),
			...Object.keys(data.providers),
		]);
		const id = makeCustomProviderId(name, existing);
		setKeyDraft(null);
		setModelDraft(null);
		setUrlDraft(null);
		const ok = await commitPatch({
			provider: id,
			providerId: id,
			displayName: name,
			protocol: customProtocol,
			baseUrl,
			apiKey: customApiKey.trim() || null,
			providerModel: customModel.trim() || null,
		});
		if (ok) {
			resetCustomForm();
			setAddingCustom(false);
		}
	};

	const protocolLabel = (proto: string) => {
		switch (proto) {
			case "openai-responses":
				return t("agent.harness.protocols.openaiResponses");
			case "anthropic":
				return t("agent.harness.protocols.anthropic");
			case "gemini":
				return t("agent.harness.protocols.gemini");
			default:
				return t("agent.harness.protocols.openaiChat");
		}
	};

	const currentProtocol =
		providerCfg.protocol || preset?.protocol || "openai-chat";
	const hasCustomBaseUrl = Boolean(providerCfg.baseUrl.trim());
	const showEndpointToggle = !isCredits && !isLocalPreset && !isCustomProvider;
	const showEndpointField = endpointOpen || hasCustomBaseUrl;

	return (
		<div className="border-b border-border/50 px-3.5 py-3 last:border-b-0">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex min-w-0 items-center gap-2">
					<AgentLogo template="agentero" />
					<span className="truncate font-medium text-sm text-foreground">
						{t("agent.harness.section")}
					</span>
					<span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
						{t("agent.harness.builtinBadge")}
					</span>
					<StatusDot tone={statusTone} label={statusLabel} />
				</div>
				<div className="flex items-center gap-2">
					<Select
						value={providerId}
						onValueChange={(next) => {
							if (next === providerId && !isHiddenCloud) return;
							setKeyDraft(null);
							setModelDraft(null);
							setUrlDraft(null);
							setEndpointOpen(false);
							setAddingCustom(false);
							void commitPatch({ provider: next });
						}}
					>
						<SelectTrigger
							size="sm"
							aria-label={t("agent.harness.providerLabel")}
							className="h-8 min-w-[175px] max-w-[235px] text-xs"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent className="max-h-80">
							{groupedPresets.map((group) => (
								<SelectGroup key={group.category}>
									<SelectLabel>
										{t(`agent.harness.categories.${group.category}`)}
									</SelectLabel>
									{group.items.map((p) => (
										<SelectItem key={p.id} value={p.id}>
											<span className="flex items-center gap-1.5">
												<span>{p.name}</span>
												{p.hasApiKey ? (
													<span
														className="size-1.5 shrink-0 rounded-full bg-emerald-500"
														aria-hidden
													/>
												) : null}
											</span>
										</SelectItem>
									))}
								</SelectGroup>
							))}
						</SelectContent>
					</Select>
					<Button
						type="button"
						variant={addingCustom ? "secondary" : "outline"}
						size="xs"
						className="h-8 gap-1 px-2 text-xs"
						disabled={busy}
						onClick={() => setAddingCustom((v) => !v)}
					>
						{addingCustom ? (
							<X className="size-3.5" aria-hidden />
						) : (
							<Plus className="size-3.5" aria-hidden />
						)}
						{t("agent.harness.addCustomProvider")}
					</Button>
				</div>
			</div>

			{addingCustom ? (
				<div className="mt-2.5 space-y-2.5 rounded-md border border-border/70 bg-muted/25 p-3">
					<span className="block font-medium text-foreground text-xs">
						{t("agent.harness.customProviderTitle")}
					</span>
					<div className="grid gap-2 sm:grid-cols-2">
						<div className="space-y-1">
							<Label
								htmlFor={customNameId}
								className="font-normal text-muted-foreground text-xs"
							>
								{t("agent.harness.customNameLabel")}
							</Label>
							<Input
								id={customNameId}
								type="text"
								autoComplete="off"
								placeholder={t("agent.harness.customNamePlaceholder")}
								className="h-8 text-xs"
								value={customName}
								onChange={(e) => setCustomName(e.currentTarget.value)}
							/>
						</div>
						<div className="space-y-1">
							<Label className="font-normal text-muted-foreground text-xs">
								{t("agent.harness.protocolLabel")}
							</Label>
							<Select
								value={customProtocol}
								onValueChange={(next) =>
									setCustomProtocol(next as WireProtocol)
								}
							>
								<SelectTrigger
									size="sm"
									aria-label={t("agent.harness.protocolLabel")}
									className="h-8 w-full text-xs"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{WIRE_PROTOCOLS.map((proto) => (
										<SelectItem key={proto} value={proto}>
											{protocolLabel(proto)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					</div>
					<div className="grid gap-2 sm:grid-cols-2">
						<div className="space-y-1">
							<Label
								htmlFor={customBaseUrlId}
								className="font-normal text-muted-foreground text-xs"
							>
								{t("agent.harness.baseUrlLabel")}
							</Label>
							<Input
								id={customBaseUrlId}
								type="text"
								autoComplete="off"
								spellCheck={false}
								placeholder={t("agent.harness.customBaseUrlPlaceholder")}
								className="h-8 font-mono text-xs"
								value={customBaseUrl}
								onChange={(e) => setCustomBaseUrl(e.currentTarget.value)}
							/>
						</div>
						<div className="space-y-1">
							<Label
								htmlFor={customModelId}
								className="font-normal text-muted-foreground text-xs"
							>
								{t("agent.harness.modelLabel")}
							</Label>
							<Input
								id={customModelId}
								type="text"
								autoComplete="off"
								spellCheck={false}
								placeholder={t("agent.harness.customModelPlaceholder")}
								className="h-8 font-mono text-xs"
								value={customModel}
								onChange={(e) => setCustomModel(e.currentTarget.value)}
							/>
						</div>
					</div>
					<div className="flex flex-wrap items-end gap-2">
						<div className="min-w-[200px] flex-1 space-y-1">
							<Label
								htmlFor={customApiKeyId}
								className="font-normal text-muted-foreground text-xs"
							>
								{t("agent.harness.keyLabel")}
							</Label>
							<Input
								id={customApiKeyId}
								type="password"
								autoComplete="off"
								placeholder={t("agent.harness.customKeyPlaceholder")}
								className="h-8 font-mono text-xs"
								value={customApiKey}
								onChange={(e) => setCustomApiKey(e.currentTarget.value)}
								onKeyDown={(e) => {
									if (
										e.key === "Enter" &&
										customName.trim() &&
										customBaseUrl.trim() &&
										!busy
									) {
										void submitCustomProvider();
									}
								}}
							/>
						</div>
						<div className="flex items-center gap-1.5">
							<Button
								type="button"
								variant="ghost"
								size="xs"
								className="h-8"
								disabled={busy}
								onClick={() => {
									resetCustomForm();
									setAddingCustom(false);
								}}
							>
								{t("agent.harness.cancelCustomProvider")}
							</Button>
							<Button
								type="button"
								size="xs"
								className="h-8"
								disabled={busy || !customName.trim() || !customBaseUrl.trim()}
								onClick={() => void submitCustomProvider()}
							>
								{t("agent.harness.createCustomProvider")}
							</Button>
						</div>
					</div>
				</div>
			) : null}

			<div className="mt-2.5 flex flex-wrap items-center gap-2">
				{!isCredits && !isLocalPreset ? (
					<Input
						type="password"
						autoComplete="off"
						aria-label={t("agent.harness.keyLabel")}
						placeholder={
							isCustomProvider
								? t("agent.harness.customKeyPlaceholder")
								: t("agent.harness.keyPlaceholder")
						}
						className="h-8 min-w-[200px] flex-1 font-mono text-xs"
						value={keyDraft ?? shownMask ?? ""}
						onChange={(e) => {
							const next = e.currentTarget.value;
							if (
								keyDraft === null &&
								shownMask != null &&
								(next === shownMask || next.startsWith(shownMask))
							) {
								setKeyDraft(next.slice(shownMask.length));
								return;
							}
							setKeyDraft(next);
						}}
						onFocus={(e) => {
							if (keyDraft === null && shownMask != null) {
								e.currentTarget.select();
							}
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter" && dirty) saveDrafts();
						}}
					/>
				) : null}
				{isLocalPreset ? (
					<Input
						type="text"
						autoComplete="off"
						spellCheck={false}
						aria-label={t("agent.harness.baseUrlLabel")}
						placeholder={preset?.defaultBaseUrl ?? ""}
						className="h-8 min-w-[200px] flex-1 font-mono text-xs"
						value={urlDraft ?? providerCfg.baseUrl}
						onChange={(e) => setUrlDraft(e.currentTarget.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && dirty) saveDrafts();
						}}
					/>
				) : null}
				<div className="relative w-52">
					<Input
						type="text"
						list={modelListId}
						autoComplete="off"
						aria-label={t("agent.harness.modelLabel")}
						placeholder={
							defaultModelHint || t("agent.harness.modelAutoPlaceholder")
						}
						className="h-8 pr-7 font-mono text-xs"
						value={modelDraft ?? currentModel}
						onChange={(e) => setModelDraft(e.currentTarget.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && dirty) saveDrafts();
						}}
					/>
					<datalist id={modelListId}>
						{modelSuggestions.map((m) => (
							<option key={m} value={m} />
						))}
					</datalist>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								className="absolute top-1 right-1 size-6 text-muted-foreground hover:text-foreground"
								disabled={loadingModels}
								aria-label={t("agent.harness.refreshModels")}
								onClick={() => void fetchModels(true)}
							>
								{loadingModels ? (
									<Loader2 className="size-3 animate-spin" />
								) : (
									<RefreshCw className="size-3" />
								)}
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("agent.harness.refreshModels")}</TooltipContent>
					</Tooltip>
				</div>
				{!isCredits || dirty ? (
					<Button
						type="button"
						variant={dirty ? "default" : "outline"}
						size="xs"
						className="h-8 px-3"
						disabled={!dirty || busy}
						onClick={saveDrafts}
					>
						{t("agent.harness.save")}
					</Button>
				) : null}
				{isCustomProvider ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								className="size-7 text-muted-foreground hover:text-destructive"
								disabled={busy}
								aria-label={t("agent.harness.deleteCustomProvider")}
								onClick={() => {
									setKeyDraft(null);
									setModelDraft(null);
									setUrlDraft(null);
									void commitPatch({ deleteProvider: providerId });
								}}
							>
								<Trash2 className="size-3.5" aria-hidden />
							</Button>
						</TooltipTrigger>
						<TooltipContent>
							{t("agent.harness.deleteCustomProvider")}
						</TooltipContent>
					</Tooltip>
				) : null}
				{isCredits && data.accountSignedIn ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								className="size-7"
								disabled={refreshingCredits}
								aria-label={t("agent.harness.refreshCredits")}
								onClick={() => void refreshCredits()}
							>
								{refreshingCredits ? (
									<Loader2 className="size-3.5 animate-spin" />
								) : (
									<RefreshCw className="size-3.5" />
								)}
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("agent.harness.refreshCredits")}</TooltipContent>
					</Tooltip>
				) : null}
			</div>

			{isCustomProvider ? (
				<div className="mt-2 flex flex-wrap items-center gap-2">
					<Input
						type="text"
						autoComplete="off"
						spellCheck={false}
						aria-label={t("agent.harness.baseUrlLabel")}
						placeholder={
							preset?.defaultBaseUrl ||
							t("agent.harness.customBaseUrlPlaceholder")
						}
						className="h-8 min-w-[200px] flex-1 font-mono text-xs"
						value={urlDraft ?? providerCfg.baseUrl}
						onChange={(e) => setUrlDraft(e.currentTarget.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && dirty) saveDrafts();
						}}
					/>
					<Select
						value={currentProtocol}
						onValueChange={(next) =>
							void commitPatch({
								providerId,
								protocol: next,
							})
						}
					>
						<SelectTrigger
							size="sm"
							aria-label={t("agent.harness.protocolLabel")}
							className="h-8 min-w-[155px] text-xs"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{WIRE_PROTOCOLS.map((proto) => (
								<SelectItem key={proto} value={proto}>
									{protocolLabel(proto)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>
			) : null}

			{showEndpointToggle ? (
				<div className="mt-2">
					<button
						type="button"
						aria-expanded={showEndpointField}
						className="inline-flex items-center gap-1 text-muted-foreground text-xs transition-colors hover:text-foreground"
						onClick={() => setEndpointOpen((v) => !v)}
					>
						<ChevronRight
							className={`size-3 shrink-0 transition-transform ${showEndpointField ? "rotate-90" : ""}`}
							aria-hidden
						/>
						<span>{t("agent.harness.customEndpointToggle")}</span>
					</button>
					{showEndpointField ? (
						<div className="mt-1.5 flex items-center gap-2">
							<Input
								type="text"
								autoComplete="off"
								spellCheck={false}
								aria-label={t("agent.harness.baseUrlLabel")}
								placeholder={preset?.defaultBaseUrl ?? ""}
								className="h-8 flex-1 font-mono text-xs"
								value={urlDraft ?? providerCfg.baseUrl}
								onChange={(e) => setUrlDraft(e.currentTarget.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && dirty) saveDrafts();
								}}
							/>
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}
