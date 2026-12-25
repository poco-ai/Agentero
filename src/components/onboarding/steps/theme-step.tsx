import { Check, LoaderCircle } from "lucide-react";
import { useTheme } from "next-themes";
import { useTranslation } from "react-i18next";
import { useThemePreviews } from "@/hooks/use-theme-previews";
import { cn } from "@/lib/core/utils";
import type { AppSettings } from "@/lib/settings";
import { applyUiTheme } from "@/lib/ui/theme";

export function ThemeStep({
	settings,
	patch,
}: {
	settings: AppSettings;
	patch: (p: Partial<AppSettings>) => void;
}) {
	const { t } = useTranslation(["onboarding", "settings"]);
	const { resolvedTheme } = useTheme();
	const isDark = resolvedTheme === "dark";
	const { previewThemes, hasPreviewData } = useThemePreviews(
		isDark,
		t("settings:appearance.uiTheme.default"),
	);

	return (
		<div className="space-y-4">
			<div className="grid grid-cols-4 gap-2">
				{previewThemes.map((item) => {
					const colors = isDark ? item.dark : item.light;
					const selected = item.name === settings.uiTheme;
					return (
						<button
							key={item.name}
							type="button"
							aria-label={t("theme.uiThemeSelect", { name: item.title })}
							aria-pressed={selected}
							onClick={() => {
								patch({ uiTheme: item.name });
								void applyUiTheme(item.name);
							}}
							className={cn(
								"group relative h-12 min-w-0 rounded-lg bg-card p-1 text-left outline-none ring-1 ring-(--hairline-ring)",
								"transition-[box-shadow,transform,background-color] duration-(--motion-duration-micro) ease-(--motion-ease-out)",
								"hover:ring-foreground/25 focus-visible:ring-2 focus-visible:ring-ring/45",
								"active:scale-[0.98]",
								selected && "bg-muted/40 ring-2 ring-ring",
							)}
						>
							<div
								className="h-full overflow-hidden rounded-(--radius-item) ring-1 ring-black/10 p-1 dark:ring-white/10"
								style={{ backgroundColor: colors.background }}
							>
								<div className="mb-0.5 flex items-center gap-1">
									<span
										className="h-1 w-1/3 rounded-full"
										style={{ backgroundColor: colors.primary }}
									/>
									<span
										className="h-1 flex-1 rounded-full opacity-60"
										style={{ backgroundColor: colors.foreground }}
									/>
								</div>
								<div
									className="rounded-(--radius-chip) border p-0.5"
									style={{
										backgroundColor: colors.card,
										borderColor: colors.border,
									}}
								>
									<div className="flex gap-1">
										<span
											className="h-1.5 flex-1 rounded-(--radius-mark)"
											style={{ backgroundColor: colors.secondary }}
										/>
										<span
											className="h-1.5 w-1/3 rounded-(--radius-mark)"
											style={{ backgroundColor: colors.accent }}
										/>
									</div>
								</div>
							</div>
							{selected ? (
								<Check
									className="absolute top-1.5 right-1.5 size-3 text-foreground"
									aria-hidden
								/>
							) : null}
						</button>
					);
				})}
			</div>
			{!hasPreviewData ? (
				<LoaderCircle className="mx-auto size-3.5 animate-spin text-muted-foreground" />
			) : null}
		</div>
	);
}
