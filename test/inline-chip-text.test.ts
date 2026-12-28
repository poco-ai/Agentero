// @vitest-environment happy-dom

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineChipText } from "@/components/agent/inline-chip-text";
import {
	encodeCommandToken,
	encodeMentionToken,
	encodeSkillToken,
	encodeVisualToken,
} from "@/lib/agent/composer-inline-tokens";
import {
	arxivRecMentionPath,
	registerPlazaMentionEntries,
} from "@/lib/agent/plaza-mention";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(() => root.unmount());
	registerPlazaMentionEntries([]);
	container.remove();
});

async function openChipTooltip(chip: HTMLElement | null) {
	expect(chip).toBeTruthy();
	await act(async () => {
		chip?.focus();
	});
	return document.body.querySelector<HTMLElement>(
		'[data-slot="tooltip-content"]',
	);
}

describe("InlineChipText", () => {
	it("draws the file chip in place with Radix tooltip trigger and opens the path", async () => {
		const onOpenPath = vi.fn();
		const markup = `帮我梳理一下 ${encodeMentionToken("notes/论文关系图.md")}`;
		await act(() =>
			root.render(
				createElement(InlineChipText, {
					markup,
					onOpenPath,
					labelForPath: (path) =>
						path === "notes/论文关系图.md" ? "论文关系图" : path,
				}),
			),
		);
		expect(container.textContent).toContain("帮我梳理一下");
		expect(container.textContent).toContain("论文关系图.md");
		expect(container.textContent).not.toContain("{{m:");
		const chip = container.querySelector<HTMLElement>("[data-composer-chip]");
		expect(chip).toBeTruthy();
		expect(chip?.dataset.slot).toBe("tooltip-trigger");
		expect(chip?.getAttribute("title")).toBeNull();
		expect(chip?.getAttribute("aria-label")).toBe("notes/论文关系图.md");
		expect(chip?.className).toContain("hover:bg-primary/10");
		expect(chip?.className).toContain("cursor-pointer");
		const tooltip = await openChipTooltip(chip);
		expect(tooltip?.textContent).toContain("论文关系图");
		expect(tooltip?.textContent).toContain("notes/论文关系图.md");
		expect(tooltip?.querySelector("svg")).toBeTruthy();
		await act(async () => {
			chip?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(onOpenPath).toHaveBeenCalledWith("notes/论文关系图.md");
	});

	it("renders skill and command chips with hover styling and rich description tooltips", async () => {
		const markup = `${encodeSkillToken("paper-html-explainer")} ${encodeCommandToken("/review")} check this`;
		await act(() =>
			root.render(
				createElement(InlineChipText, {
					markup,
					skillLabel: (id) =>
						id === "paper-html-explainer" ? "Paper Explainer" : id,
					skillDescription: (id) =>
						id === "paper-html-explainer"
							? "Build a self-contained offline HTML walkthrough."
							: undefined,
					commandDescription: (name) =>
						name === "/review" ? "Review the active changes" : undefined,
				}),
			),
		);
		const chips = Array.from(
			container.querySelectorAll<HTMLElement>("[data-composer-chip]"),
		);
		expect(chips).toHaveLength(2);

		const [skillChip, commandChip] = chips;
		expect(skillChip?.tagName).toBe("SPAN");
		expect(skillChip?.className).toContain("hover:bg-primary/10");
		expect(skillChip?.className).not.toContain("cursor-pointer");
		expect(skillChip?.textContent).toContain("Paper Explainer");
		const skillTooltip = await openChipTooltip(skillChip ?? null);
		expect(skillTooltip?.textContent).toContain("Paper Explainer");
		expect(skillTooltip?.textContent).toContain(
			"Build a self-contained offline HTML walkthrough.",
		);
		expect(skillTooltip?.querySelector("svg")).toBeTruthy();

		expect(commandChip?.tagName).toBe("SPAN");
		expect(commandChip?.className).toContain("hover:bg-primary/10");
		expect(commandChip?.textContent).toContain("/review");
		const commandTooltip = await openChipTooltip(commandChip ?? null);
		expect(commandTooltip?.textContent).toContain("/review");
		expect(commandTooltip?.textContent).toContain("Review the active changes");
		expect(commandTooltip?.querySelector("svg")).toBeTruthy();
	});

	it("renders Plaza mention chips with hover styling and metadata tooltips", async () => {
		const path = arxivRecMentionPath("2601.00001");
		registerPlazaMentionEntries([
			{
				path,
				source: "arxiv-rec",
				title: "Structured Memory for Agents",
				url: "https://arxiv.org/abs/2601.00001",
				abstract: "A concise abstract for the daily arXiv paper.",
				publishedAt: "2026-01-01",
				sourceLabel: "arXiv Daily",
			},
		]);
		const onOpenPath = vi.fn();
		await act(() =>
			root.render(
				createElement(InlineChipText, {
					markup: `Compare ${encodeMentionToken(path)}`,
					onOpenPath,
				}),
			),
		);
		const chip = container.querySelector<HTMLElement>("[data-composer-chip]");
		expect(chip?.tagName).toBe("SPAN");
		expect(chip?.className).toContain("hover:bg-primary/10");
		expect(chip?.className).not.toContain("cursor-pointer");
		const tooltip = await openChipTooltip(chip);
		expect(tooltip?.textContent).toContain("Structured Memory for Agents");
		expect(tooltip?.textContent).toContain(
			"A concise abstract for the daily arXiv paper.",
		);
		await act(async () => {
			chip?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(onOpenPath).not.toHaveBeenCalled();
	});

	it("can show chips without the surrounding prose", async () => {
		const markup = `帮我梳理一下 ${encodeMentionToken("notes/论文关系图.md")}`;
		await act(() =>
			root.render(
				createElement(InlineChipText, {
					markup,
					chipsOnly: true,
				}),
			),
		);
		expect(container.textContent).not.toContain("帮我梳理一下");
		expect(container.textContent).not.toContain("@");
		expect(container.textContent).toContain("论文关系图.md");
		expect(container.querySelector("[data-composer-chip] svg")).toBeTruthy();
	});

	it("falls back to annotationSnapshots for reloaded visual tokens", async () => {
		const markup = `Explain ${encodeVisualToken("vis-1")}`;
		await act(() =>
			root.render(
				createElement(InlineChipText, {
					markup,
					annotationSnapshots: [
						{
							n: 1,
							kind: "visual",
							page: 4,
							comment: "Attention map",
						},
					],
				}),
			),
		);
		const visualChip = container.querySelector<HTMLElement>(
			'[data-composer-chip="visual"]',
		);
		expect(visualChip).toBeTruthy();
		expect(visualChip?.textContent).toContain("Attention map");
	});
});
