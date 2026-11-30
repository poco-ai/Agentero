import {
	Check,
	Copy,
	FilePlus2,
	Languages,
	LoaderCircle,
	RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileBottomSheet } from "@/components/mobile/mobile-bottom-sheet";
import { Button } from "@/components/ui/button";
import { bridgeRpc } from "@/lib/bridge/client";
import { copyTextToClipboard } from "@/lib/core/clipboard";
import { errorText } from "@/lib/core/error";
import { invokeTranslateText } from "@/lib/translate/api";
import { DEFAULT_TRANSLATE_SETTINGS } from "@/lib/translate/defaults";

const TARGET_LANGS = [
	{ code: "zh-CN", label: "中文" },
	{ code: "en", label: "English" },
	{ code: "ja", label: "日本語" },
	{ code: "ko", label: "한국어" },
] as const;

type BridgeTranslateResult = {
	text: string;
};

export function MobileTranslateSheet({
	open,
	sourceText,
	pageNumber,
	connected,
	onClose,
	onSaveToNotes,
}: {
	open: boolean;
	sourceText: string;
	pageNumber?: number;
	connected: boolean;
	onClose: () => void;
	onSaveToNotes?: (
		quote: string,
		translation: string,
		pageNumber?: number,
	) => void;
}) {
	const { t, i18n } = useTranslation("mobile");
	const defaultTarget = i18n.language.startsWith("zh") ? "zh-CN" : "en";
	const [targetLang, setTargetLang] = useState<string>(defaultTarget);
	const [result, setResult] = useState<string>("");
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);
	const [savedNote, setSavedNote] = useState(false);

	const runTranslate = useCallback(
		async (text: string, target: string) => {
			const trimmed = text.trim();
			if (!trimmed) return;
			setLoading(true);
			setError(null);
			setResult("");
			setCopied(false);
			setSavedNote(false);
			try {
				if (connected) {
					try {
						const res = await bridgeRpc<BridgeTranslateResult>(
							"translate_text",
							{
								text: trimmed,
								sourceLang: "auto",
								targetLang: target,
								provider: "default",
							},
						);
						if (res?.text?.trim()) {
							setResult(res.text.trim());
							return;
						}
					} catch {
						// Fall back to local free translation on iOS if desktop bridge fails.
					}
				}
				const local = await invokeTranslateText({
					text: trimmed,
					sourceLang: "auto",
					targetLang: target,
					provider: DEFAULT_TRANSLATE_SETTINGS.provider,
				});
				setResult(local.trim());
			} catch (cause) {
				setError(errorText(cause) || t("reader.translateFailed"));
			} finally {
				setLoading(false);
			}
		},
		[connected, t],
	);

	useEffect(() => {
		if (!open || !sourceText.trim()) return;
		void runTranslate(sourceText, targetLang);
	}, [open, runTranslate, sourceText, targetLang]);

	const handleCopy = async () => {
		if (!result) return;
		await copyTextToClipboard(result).catch(() => undefined);
		setCopied(true);
		window.setTimeout(() => setCopied(false), 1800);
	};

	const handleSaveNote = () => {
		if (!result || !onSaveToNotes) return;
		onSaveToNotes(sourceText, result, pageNumber);
		setSavedNote(true);
		window.setTimeout(() => setSavedNote(false), 1800);
	};

	return (
		<MobileBottomSheet
			open={open}
			onClose={onClose}
			title={
				<span className="inline-flex items-center gap-2">
					<Languages className="size-4 text-primary" />
					{t("reader.translateTitle")}
				</span>
			}
			subtitle={
				pageNumber ? t("reader.pageLabel", { page: pageNumber }) : undefined
			}
			closeLabel={t("settings.closeMenu")}
			heightClassName="max-h-[78dvh]"
			footer={
				<div className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-1 overflow-x-auto">
						{TARGET_LANGS.map((lang) => (
							<button
								key={lang.code}
								type="button"
								onClick={() => setTargetLang(lang.code)}
								className={`h-8 shrink-0 rounded-full px-2.5 font-medium text-xs transition-colors active:scale-95 ${
									targetLang === lang.code
										? "bg-foreground text-background"
										: "bg-muted text-muted-foreground hover:text-foreground"
								}`}
							>
								{lang.label}
							</button>
						))}
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						{onSaveToNotes && result ? (
							<Button
								type="button"
								size="sm"
								variant="outline"
								className="h-8 gap-1.5 rounded-full px-3 text-xs"
								onClick={handleSaveNote}
							>
								{savedNote ? (
									<Check className="size-3.5 text-emerald-600" />
								) : (
									<FilePlus2 className="size-3.5" />
								)}
								{savedNote ? t("reader.savedToNotes") : t("reader.addToNotes")}
							</Button>
						) : null}
						{result ? (
							<Button
								type="button"
								size="sm"
								variant="secondary"
								className="h-8 gap-1.5 rounded-full px-3 text-xs"
								onClick={() => void handleCopy()}
							>
								{copied ? (
									<Check className="size-3.5 text-emerald-600" />
								) : (
									<Copy className="size-3.5" />
								)}
								{copied ? t("reader.copied") : t("reader.copy")}
							</Button>
						) : null}
					</div>
				</div>
			}
		>
			<div className="space-y-4 px-4 py-4">
				<blockquote className="rounded-xl border bg-muted/40 px-3.5 py-2.5 text-muted-foreground text-sm leading-relaxed select-text">
					{sourceText}
				</blockquote>

				{loading ? (
					<div className="flex items-center gap-2 py-4 text-muted-foreground text-sm">
						<LoaderCircle className="size-4 animate-spin" />
						<span>{t("reader.translating")}</span>
					</div>
				) : error ? (
					<div className="space-y-2.5 rounded-xl border border-destructive/30 bg-destructive/5 p-3.5">
						<p className="text-destructive text-sm">{error}</p>
						<Button
							type="button"
							size="sm"
							variant="outline"
							className="h-8 gap-1.5 rounded-lg text-xs"
							onClick={() => void runTranslate(sourceText, targetLang)}
						>
							<RefreshCw className="size-3.5" />
							{t("reader.retry")}
						</Button>
					</div>
				) : (
					<div className="select-text whitespace-pre-wrap text-[15px] leading-relaxed text-foreground">
						{result}
					</div>
				)}
			</div>
		</MobileBottomSheet>
	);
}
