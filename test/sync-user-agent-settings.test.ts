// @vitest-environment happy-dom

import i18next from "i18next";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MirrorSection } from "@/components/settings/panes/sync/mirror-section";
import { TooltipProvider } from "@/components/ui/tooltip";
import enSettings from "@/i18n/locales/en/settings.json";
import zhSettings from "@/i18n/locales/zh-CN/settings.json";
import { emptySyncConfig } from "@/lib/sync/api";
import {
	hasCustomS3AdvancedOptions,
	sameMirrorTarget,
} from "@/lib/sync/sync-config-controller";

describe("S3 custom User-Agent sync settings (#1434)", () => {
	it("defines matching en and zh-CN sync User-Agent i18n entries", () => {
		for (const key of [
			"userAgent",
			"userAgentHint",
			"mirrorUserAgentPlaceholder",
		] as const) {
			expect(enSettings.sync[key]).toBeTruthy();
			expect(zhSettings.sync[key]).toBeTruthy();
		}
		expect(enSettings.sync.userAgentHint).toContain("rclone/v1.70.0");
		expect(zhSettings.sync.userAgentHint).toContain("rclone/v1.70.0");
	});

	it("treats non-empty S3 userAgent as a custom advanced option", () => {
		const base = emptySyncConfig("s3");
		expect(hasCustomS3AdvancedOptions(base)).toBe(false);
		expect(hasCustomS3AdvancedOptions({ ...base, userAgent: "   " })).toBe(
			false,
		);
		expect(
			hasCustomS3AdvancedOptions({ ...base, userAgent: "rclone/v1.70.0" }),
		).toBe(true);
	});

	it("keeps mirror target matching invariant across userAgent edits", () => {
		const a = {
			...emptySyncConfig("s3"),
			endpoint: "https://s3.example.com",
			bucket: "vault",
			prefix: "lab",
			accessKey: "ak",
			userAgent: "",
		};
		const b = { ...a, userAgent: "rclone/v1.70.0" };
		expect(sameMirrorTarget(a, b)).toBe(true);
	});

	describe("MirrorSection S3 User-Agent input", () => {
		const i18n = i18next.createInstance();
		let container: HTMLDivElement;
		let root: Root;

		beforeEach(async () => {
			vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
			await i18n.init({
				lng: "en",
				fallbackLng: "en",
				defaultNS: "settings",
				interpolation: { escapeValue: false },
				resources: {
					en: { settings: enSettings },
					"zh-CN": { settings: zhSettings },
				},
			});
			container = document.createElement("div");
			document.body.append(container);
			root = createRoot(container);
		});

		afterEach(async () => {
			await act(async () => root.unmount());
			container.remove();
			vi.unstubAllGlobals();
		});

		it("renders and updates the optional User-Agent input for S3 mirrors", async () => {
			const onChange = vi.fn();
			const s3Mirror = {
				...emptySyncConfig("s3"),
				endpoint: "https://s3.example.com",
				bucket: "backup",
				userAgent: "rclone/v1.70.0",
			};
			await act(async () => {
				root.render(
					createElement(
						I18nextProvider,
						{ i18n },
						createElement(
							TooltipProvider,
							null,
							createElement(MirrorSection, {
								mirrors: [s3Mirror],
								statuses: [],
								live: {},
								onChange,
							}),
						),
					),
				);
			});

			const uaInput = container.querySelector<HTMLInputElement>(
				`input[aria-label="${enSettings.sync.userAgent}"]`,
			);
			expect(uaInput).not.toBeNull();
			expect(uaInput?.value).toBe("rclone/v1.70.0");
			expect(uaInput?.placeholder).toContain("rclone/v1.70.0");
		});
	});
});
