import {
	ChevronDown,
	CircleAlert,
	LoaderCircle,
	RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProbeDot } from "@/components/settings/provider-card";
import {
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "@/components/ui/input-group";
import {
	Popover,
	PopoverAnchor,
	PopoverContent,
} from "@/components/ui/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { accountApiOrigin } from "@/lib/account/client";
import { accountSurfaceEnabled } from "@/lib/account/visibility";
import { errorText } from "@/lib/core/error";
import { isSecretMask } from "@/lib/core/secret-mask";
import { cn } from "@/lib/core/utils";
import { notifyError, notifyInfo } from "@/lib/platform/notify";
import {
	listEmbeddingModels,
	probeEmbedding,
	probeErrorDetail,
} from "@/lib/recommend";
import {
	type AppSettings,
	type EmbeddingSettings,
	flushPendingSettings,
	getSettings,
	saveSettingsAsync,
} from "@/lib/settings";
import type { ProbeStatus } from "@/lib/ui/probe-status";

function sameEmbedding(a: EmbeddingSettings, b: EmbeddingSettings): boolean {
	return (
		a.source === b.source &&
		a.baseUrl === b.baseUrl &&
		a.apiKey === b.apiKey &&
		a.model === b.model
	);
}

export function AgentEmbeddingBlock({ settings }: { settings: AppSettings }) {
	const { t } = useTranslation(["settings", "common"]);
	// Embedding endpoint (BYOK) — local draft committed on Save (like Layout
	// provider cards). apiKey may be a Host `*` mask on load; clearing it
	// persists immediately so a stale stored secret can never mask a probe.
	const stored = settings.embedding;
	const [draft, setDraft] = useState<Partial<EmbeddingSettings>>({});
	const displaySource = draft.source ?? stored.source;
	const displayBaseUrl = draft.baseUrl ?? stored.baseUrl;
	const displayApiKey = draft.apiKey ?? stored.apiKey;
	const displayModel = draft.model ?? stored.model;

	// The built-in source stays implemented, but it is no longer offered here.
	useEffect(() => {
		if (stored.source !== "builtin") return;
		const latest = getSettings();
		void saveSettingsAsync({
			...latest,
			embedding: { ...latest.embedding, source: "custom" },
		}).catch(() => undefined);
	}, [stored.source]);

	const [embProbeBusy, setEmbProbeBusy] = useState(false);
	const [embProbeStatus, setEmbProbeStatus] = useState<ProbeStatus>("idle");
	const [embProbeDetail, setEmbProbeDetail] = useState<string | null>(null);
	const [embProbeMeta, setEmbProbeMeta] = useState<string | null>(null);
	const [discoveredModels, setDiscoveredModels] = useState<string[]>([]);
	const [embModelsBusy, setEmbModelsBusy] = useState(false);
	const [embModelsError, setEmbModelsError] = useState<string | null>(null);
	const [modelPickerOpen, setModelPickerOpen] = useState(false);
	const probeSeqRef = useRef(0);
	const modelsSeqRef = useRef(0);

	const resetProbeState = useCallback(() => {
		probeSeqRef.current += 1;
		setEmbProbeBusy(false);
		setEmbProbeStatus("idle");
		setEmbProbeDetail(null);
		setEmbProbeMeta(null);
	}, []);

	const resetModelsState = useCallback(() => {
		modelsSeqRef.current += 1;
		setEmbModelsBusy(false);
		setDiscoveredModels([]);
		setEmbModelsError(null);
		setModelPickerOpen(false);
	}, []);

	const clearStoredApiKey = useCallback(async () => {
		try {
			const latest = getSettings();
			await saveSettingsAsync({
				...latest,
				embedding: {
					...latest.embedding,
					source: "custom",
					apiKey: "",
				},
			});
			setDraft((prev) => {
				if (prev.apiKey !== "") return prev;
				const next = { ...prev };
				delete next.apiKey;
				return next;
			});
		} catch (error) {
			notifyError(errorText(error));
		}
	}, []);

	const saveAndProbe = useCallback(async () => {
		const rawBaseUrl = displayBaseUrl;
		const rawApiKey = displayApiKey;
		const rawModel = displayModel;
		const toSave: EmbeddingSettings = {
			source: "custom",
			baseUrl: rawBaseUrl.trim().replace(/\/+$/, ""),
			apiKey: rawApiKey.trim(),
			model: rawModel.trim(),
		};
		const seq = ++probeSeqRef.current;
		setEmbProbeBusy(true);
		setEmbProbeDetail(null);
		setEmbProbeMeta(null);
		setEmbModelsError(null);
		try {
			// Wait for any in-flight clear/save before comparing against committed
			// settings, so a failed clear is retried and never masked by old state.
			await flushPendingSettings();
			if (seq !== probeSeqRef.current) return;
			const latest = getSettings();
			if (!sameEmbedding(toSave, latest.embedding)) {
				await saveSettingsAsync({ ...latest, embedding: toSave });
				if (seq !== probeSeqRef.current) return;
			}
			setDraft((prev) => {
				const next = { ...prev };
				if (prev.source !== undefined) delete next.source;
				if (prev.baseUrl === rawBaseUrl) delete next.baseUrl;
				if (prev.apiKey === rawApiKey) delete next.apiKey;
				if (prev.model === rawModel) delete next.model;
				return next;
			});
			if (!toSave.baseUrl || !toSave.model) {
				setEmbProbeStatus("idle");
				return;
			}
			setEmbProbeStatus("probing");
			// Probe the freshly persisted Host config directly (no draft overrides)
			// so Settings and Plaza always test the exact same credentials.
			const result = await probeEmbedding();
			if (seq !== probeSeqRef.current) return;
			setEmbProbeStatus("ok");
			setEmbProbeDetail(null);
			setEmbProbeMeta(`${result.dim}d · ${result.latencyMs}ms`);
		} catch (error) {
			if (seq !== probeSeqRef.current) return;
			const detail = probeErrorDetail(error, [
				rawApiKey,
				stored.apiKey,
				getSettings().embedding.apiKey,
			]);
			setEmbProbeStatus("fail");
			setEmbProbeDetail(detail);
			setEmbProbeMeta(null);
			const statusLabel = t("agent.embedding.probeStatus.failed");
			notifyError(detail ? `${statusLabel}: ${detail}` : statusLabel);
		} finally {
			if (seq === probeSeqRef.current) {
				setEmbProbeBusy(false);
			}
		}
	}, [displayApiKey, displayBaseUrl, displayModel, stored.apiKey, t]);

	const fetchEmbModels = useCallback(async () => {
		const rawBaseUrl = displayBaseUrl;
		const rawApiKey = displayApiKey;
		const baseUrl = rawBaseUrl.trim();
		if (!baseUrl) return;
		const seq = ++modelsSeqRef.current;
		setEmbModelsBusy(true);
		setEmbModelsError(null);
		try {
			await flushPendingSettings();
			if (seq !== modelsSeqRef.current) return;
			const apiKey = rawApiKey.trim();
			// If the input was cleared and clearing failed (leaving a stored key
			// on the Host), avoid silently fetching models with the stale secret.
			if (!apiKey && getSettings().embedding.apiKey.trim()) {
				const fallbackLabel = t("agent.embedding.model.refreshFailed");
				setEmbModelsError(fallbackLabel);
				notifyError(fallbackLabel);
				return;
			}
			const result = await listEmbeddingModels({
				baseUrl,
				apiKey: apiKey && !isSecretMask(apiKey) ? apiKey : undefined,
			});
			if (seq !== modelsSeqRef.current) return;
			if (result.models.length === 0) {
				setDiscoveredModels([]);
				setModelPickerOpen(false);
				notifyInfo(t("agent.embedding.model.refreshEmpty"));
			} else {
				setDiscoveredModels(result.models);
				setModelPickerOpen(true);
			}
		} catch (error) {
			if (seq !== modelsSeqRef.current) return;
			const detail = probeErrorDetail(error, [
				rawApiKey,
				stored.apiKey,
				getSettings().embedding.apiKey,
			]);
			const fallbackLabel = t("agent.embedding.model.refreshFailed");
			setEmbModelsError(detail ?? fallbackLabel);
			notifyError(detail ? `${fallbackLabel}: ${detail}` : fallbackLabel);
		} finally {
			if (seq === modelsSeqRef.current) {
				setEmbModelsBusy(false);
			}
		}
	}, [displayApiKey, displayBaseUrl, stored.apiKey, t]);

	const isCustomSource = displaySource === "custom";
	const configured = Boolean(displayBaseUrl.trim() && displayModel.trim());
	const probeStatusLabel =
		embProbeStatus === "fail"
			? t("agent.embedding.probeStatus.failed")
			: embProbeStatus === "idle" && !configured
				? t("agent.embedding.probeStatus.unconfigured")
				: t(
						`agent.embedding.probeStatus.${embProbeStatus}` as "agent.embedding.probeStatus.idle",
					);
	const probeTooltip =
		embProbeStatus === "fail" && embProbeDetail
			? `${probeStatusLabel} · ${embProbeDetail}`
			: embProbeStatus === "ok" && embProbeMeta
				? `${probeStatusLabel} · ${embProbeMeta}`
				: probeStatusLabel;
	const inlineError =
		(embProbeStatus === "fail" ? embProbeDetail : null) ?? embModelsError;

	return (
		<>
			{/* Embedding endpoint (BYOK) for arxiv daily recommendation & semantic features. */}
			<div className="mb-1.5 mt-4 flex items-center justify-between gap-2">
				<SettingsSectionLabel className="mb-0 px-0">
					{t("agent.embedding.section")}
				</SettingsSectionLabel>
				{isCustomSource ? (
					<div className="flex items-center gap-1.5">
						<Tooltip>
							<TooltipTrigger asChild>
								<ProbeDot
									status={embProbeStatus}
									configured={configured}
									label={probeTooltip}
								/>
							</TooltipTrigger>
							<TooltipContent>{probeTooltip}</TooltipContent>
						</Tooltip>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={embProbeBusy}
							onClick={() => void saveAndProbe()}
						>
							{embProbeBusy ? (
								<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
							) : null}
							{embProbeBusy ? t("agent.embedding.testing") : t("common:save")}
						</Button>
					</div>
				) : null}
			</div>
			<SettingsGroup>
				{accountSurfaceEnabled && (
					<SettingsRow
						label={t("agent.embedding.agentero")}
						description={t("agent.embedding.agenteroHint")}
					>
						<Button
							variant="outline"
							size="sm"
							onClick={() => {
								const next: EmbeddingSettings = {
									source: "custom",
									baseUrl: `${accountApiOrigin}/v1`,
									model: "agentero-embedding-v1",
									apiKey: "",
								};
								resetProbeState();
								resetModelsState();
								setDraft({});
								const latest = getSettings();
								void saveSettingsAsync({
									...latest,
									embedding: next,
								}).catch((error) => notifyError(errorText(error)));
							}}
						>
							{t("agent.embedding.useAgentero")}
						</Button>
					</SettingsRow>
				)}
				<SettingsRow
					label={t("agent.embedding.source.label")}
					htmlFor="agent-embedding-source"
				>
					<Select
						value={displaySource}
						onValueChange={(value) => {
							if (value !== "custom") return;
							setDraft((prev) => ({ ...prev, source: value }));
							const latest = getSettings();
							void saveSettingsAsync({
								...latest,
								embedding: { ...latest.embedding, source: value },
							}).catch((error) => notifyError(errorText(error)));
						}}
					>
						<SelectTrigger
							id="agent-embedding-source"
							size="sm"
							className="min-w-[160px] max-w-[220px]"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="custom">
								{t("agent.embedding.source.custom")}
							</SelectItem>
						</SelectContent>
					</Select>
				</SettingsRow>
				{isCustomSource ? (
					<>
						<SettingsRow
							label={t("agent.embedding.baseUrl.label")}
							htmlFor="agent-embedding-base-url"
						>
							<Input
								id="agent-embedding-base-url"
								value={displayBaseUrl}
								onChange={(e) => {
									resetProbeState();
									resetModelsState();
									setDraft((prev) => ({ ...prev, baseUrl: e.target.value }));
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										void saveAndProbe();
									}
								}}
								placeholder="https://api.openai.com/v1"
								spellCheck={false}
								autoComplete="off"
								className="h-8 w-64 font-mono text-xs placeholder:text-muted-foreground/50"
							/>
						</SettingsRow>
						<SettingsRow
							label={t("agent.embedding.apiKey.label")}
							htmlFor="agent-embedding-api-key"
						>
							<Input
								id="agent-embedding-api-key"
								type="password"
								value={displayApiKey}
								onChange={(e) => {
									const next = e.target.value;
									resetProbeState();
									resetModelsState();
									if (!next.trim()) {
										setDraft((prev) => ({ ...prev, apiKey: "" }));
										// Clear immediately — do not wait for Save.
										if (getSettings().embedding.apiKey.trim()) {
											void clearStoredApiKey();
										}
										return;
									}
									setDraft((prev) => ({ ...prev, apiKey: next }));
								}}
								onFocus={(e) => {
									// Select the mask so the next keystroke replaces it entirely.
									if (isSecretMask(displayApiKey)) {
										e.currentTarget.select();
									}
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										void saveAndProbe();
									}
								}}
								placeholder="sk-…"
								spellCheck={false}
								autoComplete="off"
								className="h-8 w-64 font-mono text-xs placeholder:text-muted-foreground/50"
							/>
						</SettingsRow>
						<SettingsRow
							label={t("agent.embedding.model.label")}
							htmlFor="agent-embedding-model"
						>
							<Popover
								open={modelPickerOpen && discoveredModels.length > 0}
								onOpenChange={setModelPickerOpen}
							>
								<PopoverAnchor asChild>
									<InputGroup className="h-8 w-64">
										<InputGroupInput
											id="agent-embedding-model"
											value={displayModel}
											onChange={(e) => {
												resetProbeState();
												setDraft((prev) => ({
													...prev,
													model: e.target.value,
												}));
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter") {
													e.preventDefault();
													void saveAndProbe();
												}
											}}
											placeholder="text-embedding-3-small"
											spellCheck={false}
											autoComplete="off"
											className="font-mono text-xs placeholder:text-muted-foreground/50"
										/>
										<InputGroupAddon
											align="inline-end"
											className="gap-0.5 pr-1"
										>
											{discoveredModels.length > 0 ? (
												<InputGroupButton
													size="icon-xs"
													aria-label={t("agent.embedding.model.presetsAria")}
													title={t("agent.embedding.model.presetsAria")}
													onClick={() => setModelPickerOpen((open) => !open)}
												>
													<ChevronDown aria-hidden />
												</InputGroupButton>
											) : null}
											<InputGroupButton
												size="icon-xs"
												disabled={embModelsBusy || !displayBaseUrl.trim()}
												aria-label={t("agent.embedding.model.refreshAria")}
												title={t("agent.embedding.model.refreshAria")}
												onClick={() => void fetchEmbModels()}
											>
												<RefreshCw
													className={cn(embModelsBusy && "animate-spin")}
													aria-hidden
												/>
											</InputGroupButton>
										</InputGroupAddon>
									</InputGroup>
								</PopoverAnchor>
								<PopoverContent
									align="end"
									className="w-72 p-0"
									onOpenAutoFocus={(e) => {
										// Keep typing focus predictable; user can click or focus search.
										e.preventDefault();
									}}
								>
									<Command>
										<CommandInput
											placeholder={t("agent.embedding.model.searchPlaceholder")}
											className="font-mono text-xs"
										/>
										<CommandList>
											<CommandEmpty className="py-4 text-xs text-muted-foreground">
												{t("agent.embedding.model.noMatch")}
											</CommandEmpty>
											<CommandGroup>
												{discoveredModels.map((modelId) => {
													const selected = displayModel.trim() === modelId;
													return (
														<CommandItem
															key={modelId}
															value={modelId}
															data-checked={selected || undefined}
															className="font-mono text-xs"
															onSelect={() => {
																resetProbeState();
																setEmbModelsError(null);
																setDraft((prev) => ({
																	...prev,
																	model: modelId,
																}));
																setModelPickerOpen(false);
															}}
														>
															<span className="truncate">{modelId}</span>
														</CommandItem>
													);
												})}
											</CommandGroup>
										</CommandList>
									</Command>
								</PopoverContent>
							</Popover>
						</SettingsRow>
						{inlineError ? (
							<div
								role="alert"
								className="flex items-start gap-2 border-b border-(--hairline) bg-destructive/5 px-3.5 py-2 text-destructive text-xs leading-relaxed last:border-b-0"
							>
								<CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
								<span className="min-w-0 select-text break-words font-mono">
									{inlineError}
								</span>
							</div>
						) : null}
					</>
				) : null}
			</SettingsGroup>
		</>
	);
}
