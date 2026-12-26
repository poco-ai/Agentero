import "./graph.css";
export interface GraphCanvasPalette {
	isDark: boolean;
	fg: string;
	mutedFg: string;
	sidebar: string;
	card: string;
	border: string;
	brand: string;
	note: string;
	paper: string;
	paperSoft: string;
	bridge: string;
	ghostStroke: string;
	ghostCitingStroke: string;
	pillGhostFill: string;
	pillGhostCitingFill: string;
	pillShadow: string;
	yearBubbleNote: string;
	yearScale: { old: string; recent: string; unknown: string };
	origin: string;
	yearBubbleGhostFill: string;
	yearBubbleGhostCitingFill: string;
	labelBg: string;
	yearLine: string;
	yearText: string;
	yearWatermarkStroke: string;
	yearWatermarkAlpha: number;
	trackBg: string;
	trackBorder: string;
	partitions: Array<{ tone: string; ink: string }>;
	fontSans: string;
	fontMono: string;
}

function readToken(
	cs: CSSStyleDeclaration,
	name: string,
	fallback: string,
): string {
	const value = cs.getPropertyValue(name).trim();
	return value || fallback;
}

/**
 * Sample live CSS theme tokens from the container/document so the Canvas stays
 * synchronized with light/dark mode, custom theme presets, and font settings.
 */
export function resolveGraphCanvasPalette(
	element: HTMLElement | null,
): GraphCanvasPalette {
	const root = document.documentElement;
	const isDark = root.classList.contains("dark");
	const highContrast =
		typeof window !== "undefined" &&
		window.matchMedia("(prefers-contrast: more)").matches;
	const cs = getComputedStyle(element ?? root);

	const fg = readToken(cs, "--foreground", isDark ? "#f4f4f5" : "#18181b");
	const mutedFg = readToken(
		cs,
		"--muted-foreground",
		isDark ? "#a1a1aa" : "#71717a",
	);
	const sidebar = readToken(cs, "--sidebar", isDark ? "#1c1c20" : "#f4f5f7");
	const card = readToken(cs, "--card", isDark ? "#232329" : "#ffffff");
	const border = readToken(cs, "--border", isDark ? "#3f3f46" : "#d4d4d8");
	const brand = readToken(cs, "--brand", isDark ? "#60a5fa" : "#2563eb");
	const fontSans = readToken(
		cs,
		"--agentero-font-sans",
		'-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
	);
	const fontMono = readToken(
		cs,
		"--agentero-font-mono",
		"ui-monospace, SFMono-Regular, Menlo, monospace",
	);

	return {
		isDark,
		fg,
		mutedFg,
		sidebar,
		card,
		border,
		brand,
		note: isDark ? "#a78bfa" : "#6d5ce7",
		paper: isDark ? "#60a5fa" : "#2563eb",
		paperSoft: isDark ? "rgba(96,165,250,0.18)" : "rgba(37,99,235,0.11)",
		bridge: isDark ? "#f59e0b" : "#d97706",
		ghostStroke: isDark
			? highContrast
				? "#a1a1aa"
				: "#71717a"
			: highContrast
				? "#64748b"
				: "#94a3b8",
		ghostCitingStroke: isDark
			? highContrast
				? "#5eead4"
				: "#2dd4bf"
			: highContrast
				? "#0f766e"
				: "#0d9488",
		pillGhostFill: isDark
			? "rgba(35, 38, 45, 0.74)"
			: "rgba(255, 255, 255, 0.78)",
		pillGhostCitingFill: isDark
			? "rgba(19, 78, 74, 0.24)"
			: "rgba(240, 253, 250, 0.84)",
		pillShadow: isDark ? "rgba(0, 0, 0, 0.35)" : "rgba(15, 23, 42, 0.08)",
		yearScale: {
			old: readToken(cs, "--map-old", mutedFg),
			recent: readToken(cs, "--map-new", brand),
			unknown: mutedFg,
		},
		origin: readToken(cs, "--map-origin", brand),
		yearBubbleNote: isDark ? "#f59e0b" : "#ea580c",
		yearBubbleGhostFill: isDark
			? "rgba(148, 163, 184, 0.12)"
			: "rgba(148, 163, 184, 0.16)",
		yearBubbleGhostCitingFill: isDark
			? "rgba(45, 212, 191, 0.14)"
			: "rgba(13, 148, 136, 0.12)",
		labelBg: isDark ? "rgba(24, 24, 29, 0.82)" : "rgba(255, 255, 255, 0.84)",
		yearLine: isDark
			? highContrast
				? "rgba(255,255,255,0.14)"
				: "rgba(255,255,255,0.07)"
			: highContrast
				? "rgba(15,23,42,0.14)"
				: "rgba(15,23,42,0.06)",
		yearText: isDark ? "rgba(255,255,255,0.42)" : "rgba(15,23,42,0.42)",
		yearWatermarkStroke: isDark ? "#ffffff" : "#0f172a",
		yearWatermarkAlpha: isDark
			? highContrast
				? 0.28
				: 0.16
			: highContrast
				? 0.24
				: 0.14,
		trackBg: isDark ? "rgba(167,139,250,0.05)" : "rgba(109,92,231,0.04)",
		trackBorder: isDark ? "rgba(167,139,250,0.16)" : "rgba(109,92,231,0.14)",
		partitions: [
			{
				tone: readToken(cs, "--partition-1", "#5b7290"),
				ink: readToken(cs, "--partition-1-ink", isDark ? "#b8c7db" : "#465a73"),
			},
			{
				tone: readToken(cs, "--partition-2", "#527d7d"),
				ink: readToken(cs, "--partition-2-ink", isDark ? "#b1cccc" : "#3d6262"),
			},
			{
				tone: readToken(cs, "--partition-3", "#5d7b64"),
				ink: readToken(cs, "--partition-3-ink", isDark ? "#b8cbbd" : "#47604d"),
			},
			{
				tone: readToken(cs, "--partition-4", "#8a7554"),
				ink: readToken(cs, "--partition-4-ink", isDark ? "#d5c5ab" : "#6d5a3f"),
			},
			{
				tone: readToken(cs, "--partition-5", "#8a626b"),
				ink: readToken(cs, "--partition-5-ink", isDark ? "#d4b6bd" : "#6e4c54"),
			},
			{
				tone: readToken(cs, "--partition-6", "#6f6687"),
				ink: readToken(cs, "--partition-6-ink", isDark ? "#c3bdd4" : "#564e6a"),
			},
		],
		fontSans,
		fontMono,
	};
}
