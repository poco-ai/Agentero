/**
 * xterm theme derived from the app's CSS variables, so custom themes and the
 * light/dark switch carry into the rail terminal.
 */

import type { ITheme } from "@xterm/xterm";

/** ANSI palettes tuned for the app's low-chroma dark and light surfaces. */
const DARK_ANSI = [
	"#1f2329",
	"#e06c75",
	"#98c379",
	"#d19a66",
	"#61afef",
	"#c678dd",
	"#56b6c2",
	"#abb2bf",
	"#5c6370",
	"#e06c75",
	"#98c379",
	"#d19a66",
	"#61afef",
	"#c678dd",
	"#56b6c2",
	"#ffffff",
] as const;

const LIGHT_ANSI = [
	"#24292f",
	"#cf222e",
	"#116329",
	"#7d4e00",
	"#0969da",
	"#8250df",
	"#1b7c83",
	"#6e7781",
	"#57606a",
	"#a40e26",
	"#1a7f37",
	"#633c01",
	"#218bff",
	"#a475f9",
	"#3192aa",
	"#8c959f",
] as const;

let probe: CanvasRenderingContext2D | null | undefined;

function cssVariable(name: string): string {
	return getComputedStyle(document.documentElement)
		.getPropertyValue(name)
		.trim();
}

/**
 * Resolve any CSS color (the app uses `oklch(...)`) to an `rgb()`/`rgba()`
 * string. xterm parses color strings itself for WebGL and contrast checks, so
 * it cannot take the raw variable value.
 */
function resolveColor(value: string, fallback: string): string {
	if (!value) return fallback;
	try {
		if (probe === undefined) {
			probe = document.createElement("canvas").getContext("2d", {
				willReadFrequently: true,
			});
		}
		if (!probe) return fallback;
		probe.clearRect(0, 0, 1, 1);
		probe.fillStyle = "#000000";
		probe.fillStyle = value;
		probe.fillRect(0, 0, 1, 1);
		const [red, green, blue, alpha] = probe.getImageData(0, 0, 1, 1).data;
		return alpha === 255
			? `rgb(${red}, ${green}, ${blue})`
			: `rgba(${red}, ${green}, ${blue}, ${(alpha / 255).toFixed(3)})`;
	} catch {
		return fallback;
	}
}

export function terminalTheme(): ITheme {
	const dark = document.documentElement.classList.contains("dark");
	const palette = dark ? DARK_ANSI : LIGHT_ANSI;
	const fallbackBackground = dark ? "#16181d" : "#fbfbfc";
	const fallbackForeground = dark ? "#f5f6f8" : "#1c1d21";
	const background = resolveColor(cssVariable("--sidebar"), fallbackBackground);
	const foreground = resolveColor(
		cssVariable("--sidebar-foreground"),
		fallbackForeground,
	);
	return {
		background,
		foreground,
		cursor: foreground,
		cursorAccent: background,
		selectionBackground: dark
			? "rgba(96, 165, 250, 0.32)"
			: "rgba(37, 99, 235, 0.20)",
		black: palette[0],
		red: palette[1],
		green: palette[2],
		yellow: palette[3],
		blue: palette[4],
		magenta: palette[5],
		cyan: palette[6],
		white: palette[7],
		brightBlack: palette[8],
		brightRed: palette[9],
		brightGreen: palette[10],
		brightYellow: palette[11],
		brightBlue: palette[12],
		brightMagenta: palette[13],
		brightCyan: palette[14],
		brightWhite: palette[15],
	};
}

/** Re-apply the theme when the app switches light/dark or swaps themes. */
export function watchTerminalTheme(onChange: () => void): () => void {
	if (typeof MutationObserver === "undefined") return () => {};
	let frame = 0;
	const observer = new MutationObserver(() => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(onChange);
	});
	observer.observe(document.documentElement, {
		attributes: true,
		attributeFilter: ["class", "style", "data-theme"],
	});
	return () => {
		cancelAnimationFrame(frame);
		observer.disconnect();
	};
}

/** The monospace stack from Appearance → Fonts, with a safe fallback. */
export function terminalFontFamily(): string {
	const value = cssVariable("--agentero-font-mono");
	return value || "ui-monospace, SFMono-Regular, Menlo, monospace";
}
