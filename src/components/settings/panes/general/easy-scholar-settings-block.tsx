import { ExternalLink, LoaderCircle } from "lucide-react";
import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { EasyScholarRanksPicker } from "@/components/settings/panes/general/easy-scholar-ranks-picker";
import {
	PROVIDER_INPUT_CLASS,
	ProbeDot,
	ProviderCard,
	ProviderCardHeader,
	ProviderFieldRow,
} from "@/components/settings/provider-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { errorText } from "@/lib/core/error";
import { hasSecret, isSecretMask, maskSecret } from "@/lib/core/secret-mask";
import {
	type EasyScholarProbeStatus,
	probeEasyScholarKey,
} from "@/lib/easyscholar";
import { notifyError } from "@/lib/platform/notify";
import { openExternalUrl } from "@/lib/platform/open-external";
import type { EasyScholarRankId } from "@/lib/settings/easy-scholar-ranks";

export function EasyScholarSettingsBlock({
	savedKey,
	keyDraft,
	onKeyDraftChange,
	onCommitKey,
	ranks,
	onRanksChange,
}: {
	savedKey: string;
	keyDraft: string;
	onKeyDraftChange: (value: string) => void;
	onCommitKey: (value: string) => Promise<void>;
	/** EasyScholar rank systems currently shown in the Library/Paper Info. */
	ranks: readonly EasyScholarRankId[];
	onRanksChange: (next: EasyScholarRankId[]) => void | Promise<void>;
}) {
	const { t } = useTranslation("settings");
	const ranksLabelId = useId();
	const [status, setStatus] = useState<EasyScholarProbeStatus>("idle");
	const [saving, setSaving] = useState(false);
	const abortRef = useRef<AbortController | null>(null);

	const runProbe = useCallback(async () => {
		if (!hasSecret(savedKey)) {
			setStatus("idle");
			return;
		}
		abortRef.current?.abort();
		const ac = new AbortController();
		abortRef.current = ac;
		setStatus("probing");
		const ok = await probeEasyScholarKey(ac.signal);
		if (ac.signal.aborted) return;
		setStatus(ok ? "ok" : "fail");
	}, [savedKey]);

	useEffect(() => {
		void runProbe();
		return () => {
			abortRef.current?.abort();
		};
	}, [runProbe]);

	const changed = useMemo(() => {
		const saved = savedKey.trim();
		const draft = keyDraft.trim();
		if (!saved && !draft) return false;
		if (!saved || !draft) return true;
		return draft !== saved;
	}, [savedKey, keyDraft]);

	const handleConfirm = async () => {
		if (!changed || saving) return;
		setSaving(true);
		try {
			await onCommitKey(keyDraft.trim());
		} catch (error) {
			notifyError(errorText(error));
		} finally {
			setSaving(false);
		}
	};

	const statusLabel = t(
		status === "idle"
			? "general.easyScholar.probeIdle"
			: status === "probing"
				? "general.easyScholar.probeProbing"
				: status === "ok"
					? "general.easyScholar.probeOk"
					: "general.easyScholar.probeFail",
	);

	return (
		<div className="mb-5">
			<ProviderCard>
				<ProviderCardHeader
					left={
						<>
							<Tooltip>
								<TooltipTrigger asChild>
									<ProbeDot
										status={status}
										configured={hasSecret(savedKey)}
										label={statusLabel}
									/>
								</TooltipTrigger>
								<TooltipContent>{statusLabel}</TooltipContent>
							</Tooltip>
							<p className="min-w-0 truncate font-medium text-sm">
								{t("general.easyScholar.section")}
							</p>
							<Button
								type="button"
								variant="link"
								size="xs"
								className="-ml-1.5 h-auto shrink-0 px-1.5 text-primary"
								onClick={() =>
									void openExternalUrl(
										"https://www.easyscholar.cc/console/user/open",
									)
								}
							>
								<ExternalLink data-icon="inline-start" className="size-3" />
								{t("general.easyScholar.openKeyPage")}
							</Button>
						</>
					}
					right={
						<Button
							type="button"
							variant="outline"
							size="xs"
							disabled={!changed || saving}
							onClick={() => void handleConfirm()}
						>
							{saving ? (
								<LoaderCircle
									data-icon="inline-start"
									className="animate-spin"
									aria-hidden
								/>
							) : null}
							{t("general.easyScholar.confirm")}
						</Button>
					}
				/>
				<div className="grid gap-2.5">
					<ProviderFieldRow
						label={t("general.easyScholar.keyLabel")}
						htmlFor="easy-scholar-key"
					>
						<Input
							id="easy-scholar-key"
							type="password"
							autoComplete="off"
							placeholder={t("general.easyScholar.placeholder")}
							className={PROVIDER_INPUT_CLASS}
							value={keyDraft}
							onChange={(e) => {
								const next = e.currentTarget.value;
								const shownMask = hasSecret(savedKey)
									? isSecretMask(savedKey)
										? savedKey
										: maskSecret(savedKey)
									: null;
								if (
									shownMask != null &&
									(next === shownMask || next.startsWith(shownMask))
								) {
									onKeyDraftChange(next.slice(shownMask.length));
								} else {
									onKeyDraftChange(next);
								}
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" && changed && !saving) {
									void handleConfirm();
								}
							}}
						/>
					</ProviderFieldRow>
					<ProviderFieldRow
						align="start"
						label={t("general.easyScholar.ranksLabel")}
						labelId={ranksLabelId}
					>
						<EasyScholarRanksPicker
							ranks={ranks}
							labelledBy={ranksLabelId}
							onChange={(next) => void onRanksChange(next)}
						/>
					</ProviderFieldRow>
				</div>
			</ProviderCard>
		</div>
	);
}
