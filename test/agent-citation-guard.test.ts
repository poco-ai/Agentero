// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCitationLink } from "@/components/agent/rendering/agent-citation-link";
import { openExternalUrl } from "@/lib/platform/open-external";
import { type Mounted, mountRoot } from "./helpers/mount";

vi.mock("react-i18next", () => import("./helpers/i18n"));
vi.mock("@/lib/workspace/actions", () => ({ openCitation: vi.fn() }));
vi.mock("@/lib/platform/open-external", () => ({ openExternalUrl: vi.fn() }));

let mounted: Mounted;

beforeEach(() => {
	vi.mocked(openExternalUrl).mockClear();
	mounted = mountRoot();
});

afterEach(async () => {
	await mounted.unmount();
});

describe("AgentCitationLink streaming guard", () => {
	it("does not navigate an incomplete streaming citation", async () => {
		const onOpenSource = vi.fn();
		await mounted.render(
			createElement(
				AgentCitationLink,
				{ href: "streamdown:incomplete-link", onOpenSource },
				"Reference",
			),
		);
		const link = mounted.container.querySelector<HTMLAnchorElement>("a");
		expect(link?.hasAttribute("href")).toBe(false);
		await act(() => link?.click());
		expect(onOpenSource).not.toHaveBeenCalled();
	});

	it("opens external links outside the app window on click and middle-click", async () => {
		const href = "https://arxiv.org/abs/2510.13394";
		await mounted.render(
			createElement(AgentCitationLink, { href }, "arXiv:2510.13394"),
		);
		const link = mounted.container.querySelector<HTMLAnchorElement>("a");
		expect(link?.getAttribute("target")).toBe("_blank");
		expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
		expect(link?.getAttribute("draggable")).toBe("false");

		const clickEvent = new MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			button: 0,
		});
		await act(() => {
			link?.dispatchEvent(clickEvent);
		});
		expect(clickEvent.defaultPrevented).toBe(true);
		expect(openExternalUrl).toHaveBeenCalledWith(href);

		vi.mocked(openExternalUrl).mockClear();
		const middleClick = new MouseEvent("auxclick", {
			bubbles: true,
			cancelable: true,
			button: 1,
		});
		await act(() => {
			link?.dispatchEvent(middleClick);
		});
		expect(middleClick.defaultPrevented).toBe(true);
		expect(openExternalUrl).toHaveBeenCalledWith(href);

		const dragEvent = new Event("dragstart", {
			bubbles: true,
			cancelable: true,
		});
		await act(() => {
			link?.dispatchEvent(dragEvent);
		});
		expect(dragEvent.defaultPrevented).toBe(true);
	});

	it("keeps vault citations in-app without target=_blank", async () => {
		const onOpenSource = vi.fn();
		const href = "papers/demo/demo.pdf#page=1";
		await mounted.render(
			createElement(
				AgentCitationLink,
				{ href, onOpenSource, target: "_blank", rel: "noreferrer" },
				"demo.pdf",
			),
		);
		const link = mounted.container.querySelector<HTMLAnchorElement>("a");
		expect(link?.hasAttribute("target")).toBe(false);
		expect(link?.hasAttribute("rel")).toBe(false);

		const clickEvent = new MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			button: 0,
		});
		await act(() => {
			link?.dispatchEvent(clickEvent);
		});
		expect(clickEvent.defaultPrevented).toBe(true);
		expect(onOpenSource).toHaveBeenCalledWith(href);
		expect(openExternalUrl).not.toHaveBeenCalled();
	});
});
