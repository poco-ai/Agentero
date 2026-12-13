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
	noteFill: string;
	noteSoft: string;
	paper: string;
	paperFill: string;
	paperSoft: string;
	paperRing: string;
	bridge: string;
	ghostStroke: string;
	ghostFill: string;
	pillGhostFill: string;
	pillShadow: string;
	monoInk: string;
	monoInkSoft: string;
	monoNote: string;
	yearBubbleNote: string;
	yearScale: { old: string; recent: string; unknown: string };
	origin: string;
	yearBubbleGhostFill: string;
	paperNoteFill: string;
	labelBg: string;
	yearLine: string;
	yearText: string;
	trackBg: string;
	trackBorder: string;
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
		noteFill: isDark ? "#2a2442" : "#f3f0ff",
		noteSoft: isDark ? "rgba(167,139,250,0.18)" : "rgba(109,92,231,0.12)",
		paper: isDark ? "#60a5fa" : "#2563eb",
		paperFill: isDark ? "#1d293e" : "#eff6ff",
		paperSoft: isDark ? "rgba(96,165,250,0.18)" : "rgba(37,99,235,0.11)",
		paperRing: isDark ? "rgba(96,165,250,0.58)" : "rgba(37,99,235,0.48)",
		bridge: isDark ? "#f59e0b" : "#d97706",
		ghostStroke: isDark
			? highContrast
				? "#a1a1aa"
				: "#71717a"
			: highContrast
				? "#64748b"
				: "#94a3b8",
		ghostFill: isDark ? "rgba(39, 39, 46, 0.6)" : "rgba(248, 250, 252, 0.88)",
		pillGhostFill: isDark
			? "rgba(35, 38, 45, 0.74)"
			: "rgba(255, 255, 255, 0.78)",
		pillShadow: isDark ? "rgba(0, 0, 0, 0.35)" : "rgba(15, 23, 42, 0.08)",
		monoInk: isDark ? "#d4d7df" : "#2e333e",
		monoInkSoft: isDark ? "#353944" : "#ffffff",
		monoNote: isDark ? "#9ca3af" : "#525a6b",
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
		paperNoteFill: isDark ? "#202e42" : "#e0edff",
		labelBg: isDark ? "rgba(24, 24, 29, 0.82)" : "rgba(255, 255, 255, 0.84)",
		yearLine: isDark
			? highContrast
				? "rgba(255,255,255,0.14)"
				: "rgba(255,255,255,0.07)"
			: highContrast
				? "rgba(15,23,42,0.14)"
				: "rgba(15,23,42,0.06)",
		yearText: isDark ? "rgba(255,255,255,0.42)" : "rgba(15,23,42,0.42)",
		trackBg: isDark ? "rgba(167,139,250,0.05)" : "rgba(109,92,231,0.04)",
		trackBorder: isDark ? "rgba(167,139,250,0.16)" : "rgba(109,92,231,0.14)",
		fontSans,
		fontMono,
	};
}
