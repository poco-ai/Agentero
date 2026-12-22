import { Check, LoaderCircle, RotateCcw, Volume2 } from "lucide-react";
import { useTheme } from "next-themes";
import { memo, useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { FontFamilyPicker } from "@/components/settings/font-family-picker";
import {
	PageTitle,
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
import { Switch } from "@/components/ui/switch";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useThemePreviews } from "@/hooks/use-theme-previews";
import { cn } from "@/lib/core/utils";
import { getHighlightPalette } from "@/lib/pdf/highlight/palette";
import { isImeKeyboardEvent } from "@/lib/platform/ime";
import type {
	AppSettings,
	LocalePreference,
	PdfCommentDisplay,
	ThemePreference,
} from "@/lib/settings";
import {
	clampUiScale,
	DEFAULT_UI_SCALE,
	EDITOR_LINE_HEIGHT_MAX,
	EDITOR_LINE_HEIGHT_MIN,
	EDITOR_LINE_HEIGHT_STEP,
	MARKDOWN_MAX_WIDTH_PRESETS,
	PDF_COMMENT_DISPLAY_MODES,
	PDF_SCROLL_STRATEGIES,
	PDF_SPREAD_MODES,
	PDF_TRANSLATE_TAB_MODES,
	type PdfScrollStrategy,
	type PdfSpreadMode,
	type PdfTranslateTabMode,
	WIKI_EMBED_FONT_SIZE_MAX,
	WIKI_EMBED_FONT_SIZE_MIN,
} from "@/lib/settings";
import {
	HIGHLIGHT_PALETTE_IDS,
	type HighlightPaletteId,
} from "@/lib/settings/highlight-palette";
import { playCue } from "@/lib/ui/sound";
import { applyUiTheme } from "@/lib/ui/theme";

export type AppearancePaneProps = {
	theme: ThemePreference;
	uiTheme: string;
	locale: LocalePreference;
	uiScale: number;
	soundEnabled: boolean;
	editorFontSize: number;
	interfaceFontFamily: string;
	textFontFamily: string;
	monoFontFamily: string;
	editorLineHeight: number;
	showEditorToolbar: boolean;
	wikiEmbedFontSize: number;
	markdownMaxWidth: number;
	plazaEnabled: boolean;
	pdfScrollStrategy: PdfScrollStrategy;
	pdfVimKeys: boolean;
	pdfSpreadMode: PdfSpreadMode;
	pdfTranslateTab: PdfTranslateTabMode;
	pdfSentenceHover: boolean;
	pdfCommentDisplay: PdfCommentDisplay;
	pdfHighlightPalette: HighlightPaletteId;
	vimMode: boolean;
	patch: (p: Partial<AppSettings>) => void;
};

function AppearancePaneInner({
	theme,
	uiTheme,
	locale,
	uiScale,
	soundEnabled,
	editorFontSize,
	interfaceFontFamily,
	textFontFamily,
	monoFontFamily,
	editorLineHeight,
	showEditorToolbar,
	wikiEmbedFontSize,
	markdownMaxWidth,
	plazaEnabled,
	pdfScrollStrategy,
	pdfVimKeys,
	pdfSpreadMode,
	pdfTranslateTab,
	pdfSentenceHover,
	pdfCommentDisplay,
	pdfHighlightPalette,
	vimMode,
	patch,
}: AppearancePaneProps) {
	const { t } = useTranslation("settings");
	const { resolvedTheme, setTheme } = useTheme();
	const fontId = useId();
	const interfaceFontId = useId();
	const textFontId = useId();
	const monoFontId = useId();
	const lineHeightId = useId();
	const wikiEmbedFontId = useId();
	const markdownWidthId = useId();
	const uiScaleId = useId();

	const [fontSize, setFontSize] = useState(editorFontSize);
	useEffect(() => {
		setFontSize(editorFontSize);
	}, [editorFontSize]);

	useEffect(() => {
		if (fontSize === editorFontSize) return;
		const id = setTimeout(() => {
			patch({ editorFontSize: fontSize });
		}, 150);
		return () => clearTimeout(id);
	}, [fontSize, editorFontSize, patch]);

	const [embedFontSize, setEmbedFontSize] = useState(wikiEmbedFontSize);
	useEffect(() => {
		setEmbedFontSize(wikiEmbedFontSize);
	}, [wikiEmbedFontSize]);

	useEffect(() => {
		if (embedFontSize === wikiEmbedFontSize) return;
		const id = setTimeout(() => {
			patch({ wikiEmbedFontSize: embedFontSize });
		}, 150);
		return () => clearTimeout(id);
	}, [embedFontSize, wikiEmbedFontSize, patch]);

	const [lineHeight, setLineHeight] = useState(editorLineHeight);
	useEffect(() => {
		setLineHeight(editorLineHeight);
	}, [editorLineHeight]);

	useEffect(() => {
		if (lineHeight === editorLineHeight) return;
		const id = setTimeout(() => {
			patch({ editorLineHeight: lineHeight });
		}, 150);
		return () => clearTimeout(id);
	}, [lineHeight, editorLineHeight, patch]);

	const [scaleDraft, setScaleDraft] = useState<string | null>(null);

	const applyScale = (next: number) => {
		setScaleDraft(null);
		if (next !== uiScale) patch({ uiScale: next });
	};

	const commitScale = (value: string) => {
		const input = value.trim();
		const percent = /^-?\d+%?$/.test(input) ? Number.parseInt(input, 10) : NaN;
		applyScale(
			Number.isFinite(percent) ? clampUiScale(percent / 100) : uiScale,
		);
	};

	const setThemePref = (next: ThemePreference) => {
		patch({ theme: next });
		setTheme(next);
	};

	const isDark = resolvedTheme === "dark";
	const { previewThemes, hasPreviewData } = useThemePreviews(
		isDark,
		t("appearance.uiTheme.default"),
	);

	return (
		<>
			<PageTitle title={t("appearance.title")} />
			<SettingsGroup>
				<SettingsRow label={t("appearance.themeLabel")}>
					<Select
						value={theme}
						onValueChange={(v) => setThemePref(v as ThemePreference)}
					>
						<SelectTrigger size="sm" className="min-w-[120px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="system">
								{t("appearance.theme.system")}
							</SelectItem>
							<SelectItem value="light">
								{t("appearance.theme.light")}
							</SelectItem>
							<SelectItem value="dark">{t("appearance.theme.dark")}</SelectItem>
						</SelectContent>
					</Select>
				</SettingsRow>
				<div
					data-settings-row=""
					className="border-b border-border/50 px-3.5 py-3.5"
				>
					<div className="mb-2.5 flex items-center justify-between gap-3">
						<span
							data-settings-label=""
							className="font-normal text-sm text-foreground"
						>
							{t("appearance.uiThemeLabel")}
						</span>
						<span className="truncate text-muted-foreground text-xs">
							{previewThemes.find((item) => item.name === uiTheme)?.title ??
								uiTheme}
						</span>
					</div>
					<div className="agentero-scroll grid max-h-[15rem] grid-cols-2 auto-rows-[7.25rem] gap-2 overflow-y-auto overscroll-y-contain pr-1 sm:grid-cols-3">
						{previewThemes.map((item) => {
							const colors = isDark ? item.dark : item.light;
							const selected = item.name === uiTheme;
							return (
								<button
									key={item.name}
									type="button"
									aria-label={t("appearance.uiTheme.select", {
										name: item.title,
									})}
									aria-pressed={selected}
									onClick={() => {
										patch({ uiTheme: item.name });
										void applyUiTheme(item.name);
									}}
									className={cn(
										"group h-[7.25rem] min-w-0 rounded-lg border p-1 text-left outline-none",
										"transition-[border-color,box-shadow,transform,background-color] duration-[var(--motion-duration-micro)] ease-[var(--motion-ease-out)]",
										"hover:border-primary/55 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring",
										"active:scale-[0.98]",
										selected
											? "border-primary/80 bg-primary/5 ring-1 ring-primary/35"
											: "border-border/70",
									)}
								>
									<div
										className="overflow-hidden rounded-md border border-black/10 p-1.5 dark:border-white/10"
										style={{ backgroundColor: colors.background }}
									>
										<div className="mb-1 flex items-center gap-1">
											<span
												className="h-1.5 w-1/3 rounded-full"
												style={{ backgroundColor: colors.primary }}
											/>
											<span
												className="h-1.5 flex-1 rounded-full opacity-60"
												style={{ backgroundColor: colors.foreground }}
											/>
										</div>
										<div
											className="rounded border p-1.5"
											style={{
												backgroundColor: colors.card,
												borderColor: colors.border,
											}}
										>
											<div
												className="mb-1 h-1 w-2/3 rounded-full bg-current opacity-50"
												style={{ color: colors.foreground }}
											/>
											<div className="flex gap-1">
												<span
													className="h-2.5 flex-1 rounded-sm"
													style={{ backgroundColor: colors.secondary }}
												/>
												<span
													className="h-2.5 w-1/3 rounded-sm"
													style={{ backgroundColor: colors.accent }}
												/>
											</div>
										</div>
									</div>
									<div className="flex min-w-0 items-center gap-1.5 px-1 py-1">
										<span className="truncate font-medium text-xs">
											{item.title}
										</span>
										{selected ? (
											<Check
												className="ml-auto size-3.5 shrink-0 text-primary"
												aria-hidden
											/>
										) : null}
									</div>
								</button>
							);
						})}
					</div>
					{!hasPreviewData ? (
						<LoaderCircle className="mx-auto mt-2 size-3.5 animate-spin text-muted-foreground" />
					) : null}
				</div>
				<SettingsRow label={t("appearance.languageLabel")}>
					<Select
						value={locale}
						onValueChange={(v) => patch({ locale: v as LocalePreference })}
					>
						<SelectTrigger size="sm" className="min-w-[120px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="system">
								{t("appearance.language.system")}
							</SelectItem>
							<SelectItem value="en">{t("appearance.language.en")}</SelectItem>
							<SelectItem value="zh-CN">
								{t("appearance.language.zhCN")}
							</SelectItem>
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow label={t("appearance.uiScale.label")} htmlFor={uiScaleId}>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="ghost"
								size="icon"
								aria-label={t("appearance.uiScale.reset")}
								onMouseDown={(event) => {
									if (scaleDraft !== null) event.preventDefault();
								}}
								onClick={() => applyScale(DEFAULT_UI_SCALE)}
							>
								<RotateCcw aria-hidden />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("appearance.uiScale.reset")}</TooltipContent>
					</Tooltip>
					<div className="relative w-20">
						<Input
							id={uiScaleId}
							type="text"
							inputMode="numeric"
							value={scaleDraft ?? String(Math.round(uiScale * 100))}
							onChange={(event) => setScaleDraft(event.target.value)}
							onBlur={(event) => commitScale(event.currentTarget.value)}
							onKeyDown={(event) => {
								if (event.key !== "Enter" || isImeKeyboardEvent(event)) return;
								event.preventDefault();
								event.currentTarget.blur();
							}}
							aria-describedby={`${uiScaleId}-unit`}
							className="pr-7 text-right tabular-nums"
						/>
						<span
							id={`${uiScaleId}-unit`}
							className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-muted-foreground text-xs"
						>
							%
						</span>
					</div>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.sound.label")}
					htmlFor="sound-enabled"
				>
					<div className="flex items-center gap-2">
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("appearance.sound.preview")}
							disabled={!soundEnabled}
							onClick={() => playCue("done")}
						>
							<Volume2 />
						</Button>
						<Switch
							id="sound-enabled"
							checked={soundEnabled}
							onCheckedChange={(checked) => patch({ soundEnabled: checked })}
						/>
					</div>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.plaza.label")}
					htmlFor="plaza-enabled"
				>
					<Switch
						id="plaza-enabled"
						checked={plazaEnabled}
						onCheckedChange={(checked) => patch({ plazaEnabled: checked })}
					/>
				</SettingsRow>
			</SettingsGroup>

			<SettingsSectionLabel className="mt-4">
				{t("appearance.fonts.section")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow
					label={t("appearance.fonts.interface")}
					htmlFor={interfaceFontId}
				>
					<FontFamilyPicker
						id={interfaceFontId}
						fontRole="interface"
						value={interfaceFontFamily}
						onChange={(v) => patch({ interfaceFontFamily: v })}
					/>
				</SettingsRow>
				<SettingsRow label={t("appearance.fonts.text")} htmlFor={textFontId}>
					<FontFamilyPicker
						id={textFontId}
						fontRole="text"
						value={textFontFamily}
						onChange={(v) => patch({ textFontFamily: v })}
					/>
				</SettingsRow>
				<SettingsRow label={t("appearance.fonts.mono")} htmlFor={monoFontId}>
					<FontFamilyPicker
						id={monoFontId}
						fontRole="mono"
						value={monoFontFamily}
						onChange={(v) => patch({ monoFontFamily: v })}
					/>
				</SettingsRow>
			</SettingsGroup>

			<SettingsSectionLabel className="mt-4">
				{t("appearance.markdownEditor.section")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow label={t("appearance.fontSize.label")} htmlFor={fontId}>
					<div className="flex items-center gap-2">
						<input
							id={fontId}
							type="range"
							min={12}
							max={20}
							step={1}
							value={fontSize}
							onChange={(e) => setFontSize(Number(e.target.value))}
							aria-valuemin={12}
							aria-valuemax={20}
							aria-valuenow={fontSize}
							aria-valuetext={t("appearance.fontSize.value", {
								size: fontSize,
							})}
							className="w-28 accent-primary"
						/>
						<span className="w-12 text-right text-muted-foreground text-xs tabular-nums">
							{t("appearance.fontSize.value", { size: fontSize })}
						</span>
					</div>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.lineHeight.label")}
					htmlFor={lineHeightId}
				>
					<div className="flex items-center gap-2">
						<input
							id={lineHeightId}
							type="range"
							min={EDITOR_LINE_HEIGHT_MIN}
							max={EDITOR_LINE_HEIGHT_MAX}
							step={EDITOR_LINE_HEIGHT_STEP}
							value={lineHeight}
							onChange={(e) => setLineHeight(Number(e.target.value))}
							aria-valuemin={EDITOR_LINE_HEIGHT_MIN}
							aria-valuemax={EDITOR_LINE_HEIGHT_MAX}
							aria-valuenow={lineHeight}
							aria-valuetext={t("appearance.lineHeight.value", {
								value: lineHeight.toFixed(1),
							})}
							className="w-28 accent-primary"
						/>
						<span className="w-12 text-right text-muted-foreground text-xs tabular-nums">
							{t("appearance.lineHeight.value", {
								value: lineHeight.toFixed(1),
							})}
						</span>
					</div>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.wikiEmbedFontSize.label")}
					htmlFor={wikiEmbedFontId}
				>
					<div className="flex items-center gap-2">
						<input
							id={wikiEmbedFontId}
							type="range"
							min={WIKI_EMBED_FONT_SIZE_MIN}
							max={WIKI_EMBED_FONT_SIZE_MAX}
							step={1}
							value={embedFontSize}
							onChange={(e) => setEmbedFontSize(Number(e.target.value))}
							aria-valuemin={WIKI_EMBED_FONT_SIZE_MIN}
							aria-valuemax={WIKI_EMBED_FONT_SIZE_MAX}
							aria-valuenow={embedFontSize}
							aria-valuetext={t("appearance.wikiEmbedFontSize.value", {
								size: embedFontSize,
							})}
							className="w-28 accent-primary"
						/>
						<span className="w-12 text-right text-muted-foreground text-xs tabular-nums">
							{t("appearance.wikiEmbedFontSize.value", { size: embedFontSize })}
						</span>
					</div>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.markdownMaxWidth.label")}
					htmlFor={markdownWidthId}
				>
					<Select
						value={String(markdownMaxWidth)}
						onValueChange={(value) =>
							patch({ markdownMaxWidth: Number(value) })
						}
					>
						<SelectTrigger
							id={markdownWidthId}
							size="sm"
							className="min-w-[120px]"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="0">
								{t("appearance.markdownMaxWidth.full")}
							</SelectItem>
							{MARKDOWN_MAX_WIDTH_PRESETS.map((width) => (
								<SelectItem key={width} value={String(width)}>
									{t("appearance.markdownMaxWidth.value", { width })}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.editorToolbar.label")}
					htmlFor="editor-toolbar"
				>
					<Switch
						id="editor-toolbar"
						checked={showEditorToolbar}
						onCheckedChange={(v) => patch({ showEditorToolbar: v })}
					/>
				</SettingsRow>
			</SettingsGroup>

			<SettingsSectionLabel className="mt-4">
				{t("appearance.sections.pdf")}
			</SettingsSectionLabel>
			<SettingsGroup>
				<SettingsRow label={t("appearance.pdfScrollStrategy.label")}>
					<Select
						value={pdfScrollStrategy}
						onValueChange={(value) =>
							patch({ pdfScrollStrategy: value as PdfScrollStrategy })
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PDF_SCROLL_STRATEGIES.map((strategy) => (
								<SelectItem key={strategy} value={strategy}>
									{t(`appearance.pdfScrollStrategy.${strategy}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.pdfVimKeys.label")}
					htmlFor="pdf-vim-keys"
					description={
						vimMode ? undefined : t("appearance.pdfVimKeys.requiresVimMode")
					}
				>
					<Switch
						id="pdf-vim-keys"
						disabled={!vimMode}
						checked={pdfVimKeys}
						onCheckedChange={(checked) => patch({ pdfVimKeys: checked })}
					/>
				</SettingsRow>
				<SettingsRow label={t("appearance.pdfSpreadMode.label")}>
					<Select
						disabled={pdfScrollStrategy === "paginated"}
						value={pdfScrollStrategy === "paginated" ? "none" : pdfSpreadMode}
						onValueChange={(value) =>
							patch({ pdfSpreadMode: value as PdfSpreadMode })
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PDF_SPREAD_MODES.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`appearance.pdfSpreadMode.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow label={t("appearance.pdfTranslateTab.label")}>
					<Select
						value={pdfTranslateTab}
						onValueChange={(value) =>
							patch({ pdfTranslateTab: value as PdfTranslateTabMode })
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PDF_TRANSLATE_TAB_MODES.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`appearance.pdfTranslateTab.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow
					label={t("appearance.pdfSentenceHover.label")}
					htmlFor="pdf-sentence-hover"
				>
					<Switch
						id="pdf-sentence-hover"
						checked={pdfSentenceHover}
						onCheckedChange={(checked) => patch({ pdfSentenceHover: checked })}
					/>
				</SettingsRow>
				<SettingsRow label={t("appearance.pdfCommentDisplay.label")}>
					<Select
						value={pdfCommentDisplay}
						onValueChange={(value) =>
							patch({ pdfCommentDisplay: value as PdfCommentDisplay })
						}
					>
						<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{PDF_COMMENT_DISPLAY_MODES.map((mode) => (
								<SelectItem key={mode} value={mode}>
									{t(`appearance.pdfCommentDisplay.${mode}`)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</SettingsRow>
				<SettingsRow label={t("appearance.pdfHighlightPalette.label")}>
					<div className="flex items-center gap-3">
						<div className="flex items-center gap-1" aria-hidden>
							{getHighlightPalette(pdfHighlightPalette).colors.map((swatch) => (
								<span
									key={swatch.hex}
									className="size-2.5 rounded-full ring-1 ring-black/20 dark:ring-white/20"
									style={{ backgroundColor: swatch.hex }}
								/>
							))}
						</div>
						<Select
							value={pdfHighlightPalette}
							onValueChange={(value) =>
								patch({ pdfHighlightPalette: value as HighlightPaletteId })
							}
						>
							<SelectTrigger size="sm" className="min-w-[180px] max-w-[240px]">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{HIGHLIGHT_PALETTE_IDS.map((id) => (
									<SelectItem key={id} value={id}>
										{t(`appearance.pdfHighlightPalette.${id}`)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				</SettingsRow>
			</SettingsGroup>
		</>
	);
}

export const AppearancePane = memo(AppearancePaneInner);
