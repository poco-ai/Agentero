import { LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	SettingsGroup,
	SettingsRow,
	SettingsSectionLabel,
} from "@/components/settings/settings-layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import { isSecretMask } from "@/lib/core/secret-mask";
import { cn } from "@/lib/core/utils";
import { probeEmbedding, probeErrorDetail } from "@/lib/recommend";
import type { AppSettings, EmbeddingSettings } from "@/lib/settings";

export function AgentEmbeddingBlock({
	settings,
	patch,
}: {
	settings: AppSettings;
	patch: (p: Partial<AppSettings>) => void;
}) {
	const { t } = useTranslation("settings");
	// Embedding endpoint (BYOK) — local draft, committed on blur. apiKey may be a
	// host `*` mask on load; sending it back unchanged keeps the stored secret.
	const embedding = settings.embedding;
	const [embDraft, setEmbDraft] = useState<EmbeddingSettings>(() => ({
		...embedding,
	}));
	const prevEmbeddingRef = useRef(embedding);
	useEffect(() => {
		const prev = prevEmbeddingRef.current;
		prevEmbeddingRef.current = embedding;
		// Only overwrite fields that actually changed on the Host so an in-flight
		// blur save for one field (e.g. apiKey masking) cannot wipe another field
		// the user is still typing (e.g. model).
		setEmbDraft((draft) => ({
			source:
				embedding.source !== prev.source ? embedding.source : draft.source,
			baseUrl:
				embedding.baseUrl !== prev.baseUrl ? embedding.baseUrl : draft.baseUrl,
			apiKey:
				embedding.apiKey !== prev.apiKey ? embedding.apiKey : draft.apiKey,
			model: embedding.model !== prev.model ? embedding.model : draft.model,
		}));
	}, [embedding]);
	const commitEmbedding = useCallback(
		(next: Partial<EmbeddingSettings>) => {
			patch({ embedding: { ...settings.embedding, ...next } });
		},
		[patch, settings.embedding],
	);
	// The built-in source stays implemented, but it is no longer offered here.
	useEffect(() => {
		if (embedding.source !== "builtin") return;
		commitEmbedding({ source: "custom" });
	}, [embedding.source, commitEmbedding]);
	const [embProbeBusy, setEmbProbeBusy] = useState(false);
	const [embProbeStatus, setEmbProbeStatus] = useState<
		"idle" | "probing" | "ok" | "failed" | "unconfigured"
	>("idle");
	const [embProbeDetail, setEmbProbeDetail] = useState<string | null>(null);
	// Auto-flip the dot to "unconfigured" when the draft lacks a baseUrl/model
	// (and we're not in the middle of a probe). Otherwise keep the last status.
	// The built-in source has no endpoint to test, so it is skipped entirely.
	useEffect(() => {
		if (embProbeBusy) return;
		if (embDraft.source !== "custom") return;
		if (!embDraft.baseUrl.trim() || !embDraft.model.trim()) {
			setEmbProbeStatus("unconfigured");
			setEmbProbeDetail(null);
		} else if (embProbeStatus === "unconfigured") {
			setEmbProbeStatus("idle");
		}
	}, [
		embDraft.source,
		embDraft.baseUrl,
		embDraft.model,
		embProbeBusy,
		embProbeStatus,
	]);
	const runEmbProbe = useCallback(async () => {
		const baseUrl = embDraft.baseUrl.trim();
		const model = embDraft.model.trim();
		if (!baseUrl || !model) return;
		setEmbProbeBusy(true);
		setEmbProbeStatus("probing");
		setEmbProbeDetail(null);
		try {
			// Skip the apiKey override when the user has not typed a new key
			// (empty or Host `*` mask) so the Host falls back to the stored secret.
			const apiKey = embDraft.apiKey.trim();
			await probeEmbedding({
				baseUrl,
				apiKey: apiKey && !isSecretMask(apiKey) ? apiKey : undefined,
				model,
			});
			setEmbProbeStatus("ok");
			setEmbProbeDetail(null);
		} catch (error) {
			setEmbProbeStatus("failed");
			setEmbProbeDetail(
				probeErrorDetail(error, [embDraft.apiKey, settings.embedding.apiKey]),
			);
		} finally {
			setEmbProbeBusy(false);
		}
	}, [
		embDraft.apiKey,
		embDraft.baseUrl,
		embDraft.model,
		settings.embedding.apiKey,
	]);

	function embProbeDotClass(status: typeof embProbeStatus): string {
		switch (status) {
			case "ok":
				return "bg-success";
			case "failed":
				return "bg-destructive";
			case "probing":
				return "bg-warning animate-pulse";
			case "unconfigured":
				return "bg-muted-foreground/35";
			default:
				return "bg-muted-foreground/50";
		}
	}

	const isCustomSource = embDraft.source === "custom";
	const probeStatusLabel = t(
		`agent.embedding.probeStatus.${embProbeStatus}` as "agent.embedding.probeStatus.idle",
	);
	const probeTooltip =
		embProbeStatus === "failed" && embProbeDetail
			? `${probeStatusLabel} · ${embProbeDetail}`
			: probeStatusLabel;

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
								<span
									role="status"
									aria-label={probeTooltip}
									className={cn(
										"size-1.5 shrink-0 rounded-full",
										embProbeDotClass(embProbeStatus),
									)}
								/>
							</TooltipTrigger>
							<TooltipContent>{probeTooltip}</TooltipContent>
						</Tooltip>
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={
								embProbeBusy ||
								!embDraft.baseUrl.trim() ||
								!embDraft.model.trim()
							}
							onClick={() => void runEmbProbe()}
						>
							{embProbeBusy ? (
								<LoaderCircle className="size-3.5 animate-spin" aria-hidden />
							) : null}
							{embProbeBusy
								? t("agent.embedding.testing")
								: t("agent.embedding.test")}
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
								const next = {
									source: "custom" as const,
									baseUrl: `${accountApiOrigin}/v1`,
									model: "agentero-embedding-v1",
									apiKey: "",
								};
								setEmbDraft(next);
								commitEmbedding(next);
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
						value={embDraft.source}
						onValueChange={(value) => {
							if (value !== "custom") return;
							setEmbDraft((prev) => ({ ...prev, source: value }));
							commitEmbedding({ source: value });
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
								value={embDraft.baseUrl}
								onChange={(e) =>
									setEmbDraft((prev) => ({ ...prev, baseUrl: e.target.value }))
								}
								onBlur={() => {
									const trimmed = embDraft.baseUrl.trim().replace(/\/+$/, "");
									if (trimmed !== settings.embedding.baseUrl) {
										commitEmbedding({ baseUrl: trimmed });
									}
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") e.currentTarget.blur();
								}}
								placeholder="https://api.openai.com/v1"
								spellCheck={false}
								autoComplete="off"
								className="h-8 w-56 font-mono text-xs placeholder:text-muted-foreground/50"
							/>
						</SettingsRow>
						<SettingsRow
							label={t("agent.embedding.apiKey.label")}
							htmlFor="agent-embedding-api-key"
						>
							<Input
								id="agent-embedding-api-key"
								type="password"
								value={embDraft.apiKey}
								onChange={(e) =>
									setEmbDraft((prev) => ({ ...prev, apiKey: e.target.value }))
								}
								onFocus={(e) => {
									// Select the mask so the next keystroke replaces it entirely.
									if (isSecretMask(embDraft.apiKey)) {
										e.currentTarget.select();
									}
								}}
								onBlur={() => {
									const next = embDraft.apiKey.trim();
									// Unchanged mask → send as-is so the Host keeps the stored secret.
									if (next !== settings.embedding.apiKey) {
										commitEmbedding({ apiKey: next });
									}
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") e.currentTarget.blur();
								}}
								placeholder="sk-…"
								spellCheck={false}
								autoComplete="off"
								className="h-8 w-56 font-mono text-xs placeholder:text-muted-foreground/50"
							/>
						</SettingsRow>
						<SettingsRow
							label={t("agent.embedding.model.label")}
							htmlFor="agent-embedding-model"
						>
							<Input
								id="agent-embedding-model"
								value={embDraft.model}
								onChange={(e) =>
									setEmbDraft((prev) => ({ ...prev, model: e.target.value }))
								}
								onBlur={() => {
									const trimmed = embDraft.model.trim();
									if (trimmed !== settings.embedding.model) {
										commitEmbedding({ model: trimmed });
									}
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") e.currentTarget.blur();
								}}
								placeholder="text-embedding-3-small"
								spellCheck={false}
								autoComplete="off"
								className="h-8 w-56 font-mono text-xs placeholder:text-muted-foreground/50"
							/>
						</SettingsRow>
					</>
				) : null}
			</SettingsGroup>
		</>
	);
}
