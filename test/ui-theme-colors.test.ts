// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyUiTheme, DEFAULT_UI_THEME } from "@/lib/ui/theme";

const root = document.documentElement;
const sheet = document.createElement("style");
sheet.textContent = readFileSync("src/index.css", "utf8");
const probe = document.createElement("div");
probe.className = "agentero-dockview";

// Convert the resolved token to OKLCH so a change of CSS notation is harmless.
function color(token: string) {
	probe.style.color = `color-mix(in oklch, var(--${token}), var(--${token}))`;
	const value = getComputedStyle(probe).color;
	expect(value, token).toMatch(/^oklch\(/);
	const [lightness, chroma, hue, alpha = 1] = value
		.slice(6, -1)
		.split(/[\s/]+/)
		.map(Number);
	return { lightness, chroma, hue, alpha };
}

describe.each(["light", "dark"])("%s workspace colors", (mode) => {
	beforeEach(() => {
		root.classList.toggle("dark", mode === "dark");
		document.head.append(sheet);
		document.body.append(probe);
	});
	afterEach(async () => {
		await applyUiTheme(DEFAULT_UI_THEME);
		probe.remove();
		sheet.remove();
		root.classList.remove("dark");
	});

	it("keeps the default neutral and Modern Minimal blue through a preset switch", async () => {
		const neutral = color("primary");
		expect(neutral).toEqual(color("default-primary"));
		expect(neutral.chroma).toBeLessThan(0.03);
		if (mode === "light") {
			expect(neutral.lightness).toBeGreaterThan(0.25);
			expect(neutral.lightness).toBeLessThan(0.5);
		} else {
			expect(neutral.lightness).toBeGreaterThan(0.8);
		}
		expect(color("selected-tint-bg").chroma).toBeLessThan(0.03);

		await applyUiTheme("modern-minimal");
		for (const key of [
			"primary",
			"sidebar-primary",
			"ring",
			"selected-tint-bg",
			"selected-tint-ink",
		]) {
			const { chroma, hue } = color(key);
			expect(chroma, key).toBeGreaterThan(0.08);
			expect(hue, key).toBeGreaterThan(240);
			expect(hue, key).toBeLessThan(270);
		}
		await applyUiTheme(DEFAULT_UI_THEME);
		expect(color("primary")).toEqual(neutral);
	});

	it("keeps the tab strip recessed and dividers translucent", () => {
		const strip = color("dv-tabs-and-actions-container-background-color");
		expect(strip).toEqual(color("tab-strip-bg"));
		expect(strip.lightness).toBeLessThan(color("background").lightness);
		const divider = color("dv-tab-divider-color");
		expect(divider).toEqual(color("hairline"));
		expect(divider.alpha).toBeGreaterThan(0);
		expect(divider.alpha).toBeLessThan(1);
	});

	it("uses progressively stronger foreground overlays on the default sidebar", () => {
		const hover = color("button-hover");
		const active = color("button-active");
		expect(hover.lightness).toBeCloseTo(color("foreground").lightness);
		expect(hover.alpha).toBeGreaterThanOrEqual(0.06);
		expect(active.alpha).toBeGreaterThan(hover.alpha);
		expect(active.alpha).toBeLessThan(1);
	});
});
