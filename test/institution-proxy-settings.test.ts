// @vitest-environment happy-dom

import i18next from "i18next";
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneralPane } from "@/components/settings/panes/general-pane";
import { TooltipProvider } from "@/components/ui/tooltip";
import enSettings from "@/i18n/locales/en/settings.json";
import zhSettings from "@/i18n/locales/zh-CN/settings.json";
import {
	type AppSettings,
	loadSettings,
	saveSettingsAsync,
	subscribeSettings,
} from "@/lib/settings";
import { DEFAULT_SETTINGS } from "@/lib/settings/defaults";
import { applyExternalSettings as applyRealExternalSettings } from "@/lib/settings/store";

const mocks = vi.hoisted(() => ({
	institutionProxyProbe: vi.fn(),
	institutionProxyLoginOpen: vi.fn(),
	institutionProxyLoginClear: vi.fn(),
	institutionProxyPresets: vi.fn(),
	networkSystemProxy: vi.fn(),
	settingsGet: vi.fn(),
	settingsSet: vi.fn(),
	notifyError: vi.fn(),
	notifySuccess: vi.fn(),
	applyExternalSettings: vi.fn(),
	patch: vi.fn(),
}));

vi.mock("@/generated/bindings", () => ({
	commands: {
		institutionProxyProbe: mocks.institutionProxyProbe,
		institutionProxyLoginOpen: mocks.institutionProxyLoginOpen,
		institutionProxyLoginClear: mocks.institutionProxyLoginClear,
		institutionProxyPresets: mocks.institutionProxyPresets,
		networkSystemProxy: mocks.networkSystemProxy,
		settingsGet: mocks.settingsGet,
		settingsSet: mocks.settingsSet,
	},
}));
vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => true }));
vi.mock("@/lib/platform/notify", () => ({
	notifyError: mocks.notifyError,
	notifySuccess: mocks.notifySuccess,
}));
vi.mock("@/lib/settings/store", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/settings/store")>();
	return {
		...actual,
		applyExternalSettings: (
			...args: Parameters<typeof actual.applyExternalSettings>
		) => {
			mocks.applyExternalSettings(...args);
			return actual.applyExternalSettings(...args);
		},
	};
});
vi.mock("@/components/ui/dropdown-menu", () => ({
	DropdownMenu: ({ children }: { children?: React.ReactNode }) =>
		createElement("div", { "data-mock-dropdown": "true" }, children),
	DropdownMenuTrigger: ({ children }: { children?: React.ReactNode }) =>
		createElement("div", null, children),
	DropdownMenuContent: ({ children }: { children?: React.ReactNode }) =>
		createElement("div", null, children),
	DropdownMenuLabel: ({ children }: { children?: React.ReactNode }) =>
		createElement("div", null, children),
	DropdownMenuItem: ({
		children,
		onSelect,
	}: {
		children?: React.ReactNode;
		onSelect?: () => void;
	}) =>
		createElement(
			"button",
			{ type: "button", "data-mock-dropdown-item": "true", onClick: onSelect },
			children,
		),
}));
vi.mock("@/components/ui/select", () => {
	const SelectContext = {
		onValueChange: undefined as ((value: string) => void) | undefined,
		value: "" as string,
	};
	return {
		Select: ({
			value,
			onValueChange,
			children,
		}: {
			value?: string;
			onValueChange?: (value: string) => void;
			children?: React.ReactNode;
		}) => {
			SelectContext.onValueChange = onValueChange;
			SelectContext.value = value ?? "";
			return createElement(
				"div",
				{ "data-mock-select": value ?? "" },
				children,
			);
		},
		SelectTrigger: ({
			id,
			children,
		}: {
			id?: string;
			children?: React.ReactNode;
		}) =>
			createElement("div", { id, "data-mock-select-trigger": id }, children),
		SelectValue: () => createElement("span", null, SelectContext.value),
		SelectContent: ({ children }: { children?: React.ReactNode }) =>
			createElement("div", null, children),
		SelectItem: ({
			value,
			children,
		}: {
			value: string;
			children?: React.ReactNode;
		}) => {
			const handler = SelectContext.onValueChange;
			return createElement(
				"button",
				{
					type: "button",
					"data-mock-select-item": value,
					onClick: () => handler?.(value),
				},
				children,
			);
		},
	};
});
vi.mock("@/lib/web-view/sidebar-browser-url", () => ({
	supportsSidebarBrowser: () => false,
}));
vi.mock("@/components/settings/panes/general/alphaxiv-auth-card", () => ({
	AlphaXivAuthCard: () => null,
}));
vi.mock("@/components/settings/panes/general/connector-settings-block", () => ({
	ConnectorSettingsBlock: () => null,
}));
vi.mock(
	"@/components/settings/panes/general/easy-scholar-settings-block",
	() => ({
		EasyScholarSettingsBlock: () => null,
	}),
);
vi.mock("@/components/settings/panes/general/finder-integration-row", () => ({
	FinderIntegrationRow: () => null,
}));
vi.mock("@/components/settings/panes/general/mcp-settings-block", () => ({
	McpSettingsBlock: () => null,
}));
vi.mock("@/components/settings/panes/general/openreview-auth-row", () => ({
	OpenReviewAuthRow: () => null,
}));
vi.mock("@/components/settings/panes/general/privacy-settings-block", () => ({
	PrivacySettingsBlock: () => null,
}));
vi.mock("@/components/settings/panes/general/terminal-app-row", () => ({
	TerminalAppRow: () => null,
}));

const i18n = i18next.createInstance();
let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	mocks.institutionProxyPresets.mockResolvedValue({ status: "ok", data: [] });
	mocks.networkSystemProxy.mockResolvedValue({ status: "ok", data: null });
	mocks.settingsSet.mockImplementation(async (next: AppSettings) => ({
		status: "ok",
		data: next,
	}));
	applyRealExternalSettings(DEFAULT_SETTINGS);
	mocks.applyExternalSettings.mockClear();
	await i18n.init({
		lng: "zh-CN",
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

async function renderPane(overrides: Partial<typeof DEFAULT_SETTINGS> = {}) {
	await act(async () => {
		root.render(
			createElement(
				I18nextProvider,
				{ i18n },
				createElement(
					TooltipProvider,
					null,
					createElement(GeneralPane, {
						settings: {
							...DEFAULT_SETTINGS,
							institutionProxyType: "wengine",
							institutionProxyPrefix: "https://webvpn.example.edu",
							institutionProxyCookie: "",
							...overrides,
						},
						patch: mocks.patch,
						hostContext: { kind: "local" },
					}),
				),
			),
		);
	});
}

function buttonByText(label: string): HTMLButtonElement | undefined {
	return Array.from(
		container.querySelectorAll<HTMLButtonElement>("button"),
	).find((btn) => btn.textContent?.trim() === label);
}

describe("Institution proxy settings (#1383)", () => {
	it("keeps en and zh-CN institutionProxy i18n keys in sync", () => {
		const enKeys = Object.keys(enSettings.general.institutionProxy).sort();
		const zhKeys = Object.keys(zhSettings.general.institutionProxy).sort();
		expect(zhKeys).toEqual(enKeys);
	});

	it("distinguishes not-logged-in, session-active, and auth-expired probe states", async () => {
		await renderPane();
		const testBtn = buttonByText(i18n.t("general.institutionProxy.test"));
		expect(testBtn).toBeDefined();

		// 1. No saved cookie -> notLoggedIn (never cookieExpired)
		mocks.institutionProxyProbe.mockResolvedValueOnce({
			status: "error",
			error: {
				code: "institution_proxy_not_logged_in",
				message: "not logged in: no saved institution proxy cookie",
			},
		});
		await act(async () => {
			testBtn?.click();
		});
		expect(mocks.notifyError).toHaveBeenCalledWith(
			i18n.t("general.institutionProxy.notLoggedIn"),
		);
		expect(mocks.notifyError).not.toHaveBeenCalledWith(
			i18n.t("general.institutionProxy.cookieExpired"),
		);
		expect(container.textContent).toContain(
			i18n.t("general.institutionProxy.notLoggedIn"),
		);

		// 2. Active session (PDF unverified / bot wall) -> Session scope, no error toast
		mocks.notifyError.mockClear();
		mocks.institutionProxyProbe.mockResolvedValueOnce({
			status: "ok",
			data: { scope: "session", kind: "wengine", bytes: 0 },
		});
		await act(async () => {
			testBtn?.click();
		});
		expect(mocks.notifyError).not.toHaveBeenCalled();
		expect(container.textContent).toContain(
			i18n.t("general.institutionProxy.probeScope.session"),
		);

		// 3. Saved cookie rejected / redirected to login -> cookieExpired
		mocks.institutionProxyProbe.mockResolvedValueOnce({
			status: "error",
			error: {
				code: "institution_proxy_auth_required",
				message: "authentication required: gateway redirected to login",
			},
		});
		await act(async () => {
			testBtn?.click();
		});
		expect(mocks.notifyError).toHaveBeenCalledWith(
			i18n.t("general.institutionProxy.cookieExpired"),
		);
	});

	it("enables clear-login even when saved cookie is empty and calls institutionProxyLoginClear", async () => {
		await renderPane({ institutionProxyCookie: "" });
		const clearBtn = container.querySelector<HTMLButtonElement>(
			`button[aria-label="${i18n.t("general.institutionProxy.clearLogin")}"]`,
		);
		expect(clearBtn).not.toBeNull();
		expect(clearBtn?.disabled).toBe(false);

		const clearedSettings = {
			...DEFAULT_SETTINGS,
			institutionProxyType: "wengine",
			institutionProxyPrefix: "https://webvpn.example.edu",
			institutionProxyCookie: "",
		};
		mocks.institutionProxyLoginClear.mockResolvedValueOnce({
			status: "ok",
			data: clearedSettings,
		});
		await act(async () => {
			clearBtn?.click();
		});
		expect(mocks.institutionProxyLoginClear).toHaveBeenCalledWith(
			"https://webvpn.example.edu",
		);
		expect(mocks.applyExternalSettings).toHaveBeenCalledWith(clearedSettings);
	});

	it("resets CARSI publisher probe state when saved cookies are cleared", async () => {
		const savedCookie = JSON.stringify({
			"dl.acm.org": "_shibsession_1=abc",
		});
		await renderPane({
			institutionProxyType: "carsi",
			institutionProxyPrefix: "https://dl.acm.org/action/ssostart",
			institutionProxyCookie: savedCookie,
		});

		const testBtns = container.querySelectorAll<HTMLButtonElement>(
			`button[aria-label="${i18n.t("general.institutionProxy.test")}"]`,
		);
		expect(testBtns.length).toBeGreaterThan(0);

		mocks.institutionProxyProbe.mockResolvedValueOnce({
			status: "ok",
			data: { scope: "session", kind: "carsi", bytes: 0 },
		});
		await act(async () => {
			testBtns[0]?.click();
		});
		expect(container.textContent).toContain(
			i18n.t("general.institutionProxy.probeOk"),
		);

		// Clearing the saved cookie must reset the cached probe result so the
		// row no longer displays "Available" / "可用".
		await renderPane({
			institutionProxyType: "carsi",
			institutionProxyPrefix: "https://dl.acm.org/action/ssostart",
			institutionProxyCookie: "",
		});
		expect(container.textContent).not.toContain(
			i18n.t("general.institutionProxy.probeOk"),
		);
		expect(container.textContent).toContain(
			i18n.t("general.institutionProxy.carsiNotSaved"),
		);
	});

	it("hydrates per-gateway cookies across ZJU -> USTC -> ZJU switches and isolates clear-login", async () => {
		const zjuPrefix = "https://webvpn.zju.edu.cn";
		const ustcPrefix = "https://wvpn.ustc.edu.cn";
		const hostBuckets: Record<string, string> = {
			[zjuPrefix]: "********",
		};
		const bucketFor = (type: string, prefix: string) =>
			type === "carsi" ? "carsi" : prefix.trim().replace(/\/+$/, "");

		mocks.institutionProxyPresets.mockResolvedValue({
			status: "ok",
			data: [
				{ id: "zju", kind: "wengine", prefix: zjuPrefix, autoLogin: false },
				{ id: "ustc", kind: "wengine", prefix: ustcPrefix, autoLogin: false },
			],
		});
		mocks.settingsSet.mockImplementation(async (incoming: AppSettings) => {
			const bucket = bucketFor(
				incoming.institutionProxyType,
				incoming.institutionProxyPrefix,
			);
			const hydratedCookie = incoming.institutionProxyCookie
				? incoming.institutionProxyCookie
				: (hostBuckets[bucket] ?? "");
			return {
				status: "ok",
				data: {
					...incoming,
					institutionProxyCookie: hydratedCookie,
					institutionProxyCookies: { ...hostBuckets },
				},
			};
		});
		mocks.institutionProxyLoginClear.mockImplementation(
			async (targetPrefix: string | null) => {
				const current = loadSettings();
				const target = targetPrefix?.trim().replace(/\/+$/, "") || "";
				delete hostBuckets[target];
				return {
					status: "ok",
					data: {
						...current,
						institutionProxyCookie:
							target === current.institutionProxyPrefix
								? ""
								: current.institutionProxyCookie,
						institutionProxyCookies: { ...hostBuckets },
					},
				};
			},
		);

		const initial: AppSettings = {
			...DEFAULT_SETTINGS,
			institutionProxyType: "wengine",
			institutionProxyPrefix: zjuPrefix,
			institutionProxyCookie: hostBuckets[zjuPrefix],
			institutionProxyCookies: { ...hostBuckets },
		};
		applyRealExternalSettings(initial);

		function StatefulPane() {
			const [current, setCurrent] = useState<AppSettings>(initial);
			useEffect(() => subscribeSettings(setCurrent), []);
			return createElement(GeneralPane, {
				settings: current,
				patch: (partial) => {
					void saveSettingsAsync({ ...loadSettings(), ...partial });
				},
				hostContext: { kind: "local" },
			});
		}

		await act(async () => {
			root.render(
				createElement(
					I18nextProvider,
					{ i18n },
					createElement(TooltipProvider, null, createElement(StatefulPane)),
				),
			);
		});

		const cookieInput = () =>
			container.querySelector<HTMLInputElement>(
				"#institution-proxy-prefix-cookie",
			);
		const presetBtn = (prefix: string) =>
			Array.from(
				container.querySelectorAll<HTMLButtonElement>(
					"[data-mock-dropdown-item]",
				),
			).find((btn) => btn.textContent?.includes(prefix));

		expect(cookieInput()?.value).toBe("********");

		// Switch ZJU -> USTC (unlogged)
		await act(async () => {
			presetBtn(ustcPrefix)?.click();
		});
		expect(mocks.settingsSet).toHaveBeenLastCalledWith(
			expect.objectContaining({
				institutionProxyPrefix: ustcPrefix,
				institutionProxyCookie: "",
			}),
			expect.arrayContaining(["institutionProxyPrefix"]),
		);
		expect(cookieInput()?.value).toBe("");

		// Clear login on USTC must not erase ZJU's saved cookie
		const clearBtn = container.querySelector<HTMLButtonElement>(
			`button[aria-label="${i18n.t("general.institutionProxy.clearLogin")}"]`,
		);
		await act(async () => {
			clearBtn?.click();
		});
		expect(mocks.institutionProxyLoginClear).toHaveBeenCalledWith(ustcPrefix);
		expect(hostBuckets[zjuPrefix]).toBe("********");

		// Switch USTC -> ZJU: restores ZJU's cookie and passes probe without re-login
		await act(async () => {
			presetBtn(zjuPrefix)?.click();
		});
		expect(cookieInput()?.value).toBe("********");

		mocks.institutionProxyProbe.mockResolvedValueOnce({
			status: "ok",
			data: { scope: "session", kind: "wengine", bytes: 0 },
		});
		const testBtn = buttonByText(i18n.t("general.institutionProxy.test"));
		await act(async () => {
			testBtn?.click();
		});
		expect(mocks.institutionProxyProbe).toHaveBeenCalledWith(null);
		expect(container.textContent).toContain(
			i18n.t("general.institutionProxy.probeScope.session"),
		);
	});

	it("hydrates saved cookie before autoLogin preset login check (PKU -> ZJU -> PKU)", async () => {
		const pkuPrefix = "https://webvpn.pku.edu.cn";
		const zjuPrefix = "https://webvpn.zju.edu.cn";
		const hostBuckets: Record<string, string> = {
			[pkuPrefix]: "*********",
			[zjuPrefix]: "*****",
		};
		mocks.institutionProxyPresets.mockResolvedValue({
			status: "ok",
			data: [
				{ id: "pku", kind: "wengine", prefix: pkuPrefix, autoLogin: true },
				{ id: "zju", kind: "wengine", prefix: zjuPrefix, autoLogin: false },
			],
		});
		mocks.settingsSet.mockImplementation(async (incoming: AppSettings) => {
			const hydratedCookie =
				incoming.institutionProxyCookie ||
				hostBuckets[incoming.institutionProxyPrefix] ||
				"";
			return {
				status: "ok",
				data: {
					...incoming,
					institutionProxyCookie: hydratedCookie,
					institutionProxyCookies: { ...hostBuckets },
				},
			};
		});
		let cookieAtLoginOpen = "";
		mocks.institutionProxyLoginOpen.mockImplementation(async () => {
			cookieAtLoginOpen = loadSettings().institutionProxyCookie;
			return { status: "ok", data: true };
		});
		mocks.institutionProxyProbe.mockResolvedValueOnce({
			status: "ok",
			data: { scope: "session", kind: "wengine", bytes: 0 },
		});

		const initial: AppSettings = {
			...DEFAULT_SETTINGS,
			institutionProxyType: "wengine",
			institutionProxyPrefix: zjuPrefix,
			institutionProxyCookie: hostBuckets[zjuPrefix],
			institutionProxyCookies: { ...hostBuckets },
		};
		applyRealExternalSettings(initial);

		function StatefulPane() {
			const [current, setCurrent] = useState<AppSettings>(initial);
			useEffect(() => subscribeSettings(setCurrent), []);
			return createElement(GeneralPane, {
				settings: current,
				patch: (partial) => {
					void saveSettingsAsync({ ...loadSettings(), ...partial });
				},
				hostContext: { kind: "local" },
			});
		}

		await act(async () => {
			root.render(
				createElement(
					I18nextProvider,
					{ i18n },
					createElement(TooltipProvider, null, createElement(StatefulPane)),
				),
			);
		});

		const pkuBtn = Array.from(
			container.querySelectorAll<HTMLButtonElement>(
				"[data-mock-dropdown-item]",
			),
		).find((btn) => btn.textContent?.includes(pkuPrefix));
		expect(pkuBtn).toBeDefined();

		await act(async () => {
			pkuBtn?.click();
		});

		expect(mocks.settingsSet).toHaveBeenCalledWith(
			expect.objectContaining({
				institutionProxyPrefix: pkuPrefix,
				institutionProxyType: "wengine",
				institutionProxyCookie: "",
			}),
			expect.arrayContaining(["institutionProxyPrefix"]),
		);
		expect(mocks.institutionProxyLoginOpen).toHaveBeenCalledWith(
			pkuPrefix,
			true,
		);
		expect(cookieAtLoginOpen).toBe("*********");
		expect(mocks.institutionProxyProbe).toHaveBeenCalledWith(null);
	});

	it("keeps cookie across non-CARSI type toggles, isolates CARSI switches, and clears CARSI with null prefix", async () => {
		const zjuPrefix = "https://webvpn.zju.edu.cn";
		await renderPane({
			institutionProxyType: "wengine",
			institutionProxyPrefix: zjuPrefix,
			institutionProxyCookie: "********",
		});

		const selectType = (value: string) =>
			container.querySelector<HTMLButtonElement>(
				`button[data-mock-select-item="${value}"]`,
			);

		// wengine -> auto on the same gateway preserves the active cookie
		await act(async () => {
			selectType("auto")?.click();
		});
		expect(mocks.patch).toHaveBeenLastCalledWith({
			institutionProxyType: "auto",
		});

		// wengine -> carsi switches bucket and sends empty cookie so Host hydrates CARSI without leaking gateway cookie
		await act(async () => {
			selectType("carsi")?.click();
		});
		expect(mocks.patch).toHaveBeenLastCalledWith({
			institutionProxyType: "carsi",
			institutionProxyCookie: "",
		});

		// Clearing login in CARSI mode passes null even when a gateway prefix is still stored
		await renderPane({
			institutionProxyType: "carsi",
			institutionProxyPrefix: zjuPrefix,
			institutionProxyCookie: "****",
		});
		mocks.institutionProxyLoginClear.mockResolvedValueOnce({
			status: "ok",
			data: {
				...DEFAULT_SETTINGS,
				institutionProxyType: "carsi",
				institutionProxyPrefix: zjuPrefix,
				institutionProxyCookie: "",
				institutionProxyCookies: { [zjuPrefix]: "********" },
			},
		});
		const clearBtn = container.querySelector<HTMLButtonElement>(
			`button[aria-label="${i18n.t("general.institutionProxy.clearLogin")}"]`,
		);
		await act(async () => {
			clearBtn?.click();
		});
		expect(mocks.institutionProxyLoginClear).toHaveBeenCalledWith(null);
	});

	it("resets the CARSI SSO prefix when switching back to a gateway type (#1374)", async () => {
		// A leftover publisher SSO prefix (e.g. the ACM ssostart entry) is not
		// a gateway URL: the Host would keep inferring the carsi type from it,
		// so leaving CARSI must drop it alongside the bucket-boundary cookie.
		const acmSso = "https://dl.acm.org/action/ssostart";
		await renderPane({
			institutionProxyType: "carsi",
			institutionProxyPrefix: acmSso,
			institutionProxyCookie: '{"dl.acm.org":"JSESSIONID=x"}',
		});

		const selectType = (value: string) =>
			container.querySelector<HTMLButtonElement>(
				`button[data-mock-select-item="${value}"]`,
			);

		await act(async () => {
			selectType("subdomain")?.click();
		});
		expect(mocks.patch).toHaveBeenLastCalledWith({
			institutionProxyType: "subdomain",
			institutionProxyPrefix: "",
			institutionProxyCookie: "",
		});

		// Gateway-side toggles never touch the prefix, so the CARSI reset is
		// scoped to actually leaving the mode.
		await renderPane({
			institutionProxyType: "auto",
			institutionProxyPrefix: "https://webvpn.example.edu",
			institutionProxyCookie: "********",
		});
		await act(async () => {
			selectType("wengine")?.click();
		});
		expect(mocks.patch).toHaveBeenLastCalledWith({
			institutionProxyType: "wengine",
		});
	});
});
