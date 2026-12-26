import { Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { useTranslation } from "react-i18next";
import { SegmentedControl } from "@/components/shared/segmented-control";
import type { ThemePreference } from "@/lib/settings";

type ModeLabelKey = "theme.modeSystem" | "theme.modeLight" | "theme.modeDark";

const MODES: {
	value: ThemePreference;
	icon: typeof Monitor;
	labelKey: ModeLabelKey;
}[] = [
	{ value: "system", icon: Monitor, labelKey: "theme.modeSystem" },
	{ value: "light", icon: Sun, labelKey: "theme.modeLight" },
	{ value: "dark", icon: Moon, labelKey: "theme.modeDark" },
];

/** System / Light / Dark picker as a sliding icon segmented control. */
export function ThemeModeSwitch({
	value,
	onChange,
}: {
	value: ThemePreference;
	onChange: (next: ThemePreference) => void;
}) {
	const { t } = useTranslation("onboarding");
	const { setTheme } = useTheme();

	return (
		<SegmentedControl<ThemePreference>
			size="sm"
			layoutId="theme-mode-indicator"
			value={value}
			onChange={(mode) => {
				onChange(mode);
				setTheme(mode);
			}}
			itemClassName="w-7 px-0"
			options={MODES.map(({ value: mode, icon: Icon, labelKey }) => ({
				value: mode,
				icon: <Icon aria-hidden />,
				ariaLabel: t(labelKey),
				title: t(labelKey),
			}))}
		/>
	);
}
