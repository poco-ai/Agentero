// @vitest-environment happy-dom

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import type { TFunction } from "i18next";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionStore } from "@/lib/agent/agent-session-store";
import { PERMISSION_DECLINED_RESTRICTED_PHASE } from "@/lib/agent/api";
import {
	createAgentSessionController,
	ensureAgentRuntimeListeners,
	registerAgentRuntimeScope,
	unregisterAgentRuntimeScope,
} from "@/lib/agent/runtime/session-controller";
import { loadSettings, saveSettings } from "@/lib/settings";
import { DEFAULT_SETTINGS } from "@/lib/settings/defaults";

const notifyWarningMock = vi.fn();
let statusCallback:
	| ((ev: { sessionId: string; phase: string; detail?: string | null }) => void)
	| null = null;

vi.mock("@/lib/agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/agent")>();
	const noopListen = () => Promise.resolve(() => {});
	return {
		...actual,
		listenAgentStream: noopListen,
		listenAgentTool: noopListen,
		listenAgentPlan: noopListen,
		listenAgentUsage: noopListen,
		listenAgentCommands: noopListen,
		listenAgentSessionInfo: noopListen,
		listenAgentModels: noopListen,
		listenAgentEffort: noopListen,
		listenAgentFastMode: noopListen,
		listenAgentCompleted: noopListen,
		listenAgentFailed: noopListen,
		listenAgentStatus: (
			cb: (ev: {
				sessionId: string;
				phase: string;
				detail?: string | null;
			}) => void,
		) => {
			statusCallback = cb;
			return Promise.resolve(() => {
				statusCallback = null;
			});
		},
	};
});

vi.mock("@/lib/platform/notify", () => ({
	notifyError: vi.fn(),
	notifyInfo: vi.fn(),
	notifyWarning: (...args: unknown[]) => notifyWarningMock(...args),
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, params?: Record<string, unknown>) =>
			params ? `${key}:${JSON.stringify(params)}` : key,
		i18n: { language: "en" },
	}),
	initReactI18next: { type: "3rdParty", init: () => {} },
}));

import { ComposerPermissionToggle } from "@/components/agent/agent-config-bar";
import { TooltipProvider } from "@/components/ui/tooltip";

describe("ComposerPermissionToggle", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		saveSettings({ ...DEFAULT_SETTINGS });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		saveSettings({ ...DEFAULT_SETTINGS });
	});

	it("switches permission mode and strict context scope from the Agent bar popover", async () => {
		await act(async () => {
			root.render(
				createElement(
					TooltipProvider,
					null,
					createElement(ComposerPermissionToggle, { side: "bottom" }),
				),
			);
		});

		const trigger = container.querySelector("button");
		expect(trigger).not.toBeNull();
		expect(trigger?.textContent).toContain(
			"permission.control.short.restricted",
		);

		await act(async () => {
			trigger?.click();
		});

		const options = Array.from(
			document.body.querySelectorAll("[data-permission-mode]"),
		) as HTMLButtonElement[];
		expect(options).toHaveLength(3);
		expect(options[0]?.getAttribute("aria-pressed")).toBe("true");

		await act(async () => {
			options[2]?.click();
		});
		expect(loadSettings().agentPermissionMode).toBe("auto");
		expect(trigger?.textContent).toContain("permission.control.short.auto");

		const strictSwitch = document.body.querySelector(
			'[role="switch"]',
		) as HTMLButtonElement | null;
		expect(strictSwitch).not.toBeNull();
		expect(strictSwitch?.getAttribute("aria-checked")).toBe("false");

		await act(async () => {
			strictSwitch?.click();
		});
		expect(loadSettings().agentStrictContextScope).toBe(true);
		expect(strictSwitch?.getAttribute("aria-checked")).toBe("true");
	});
});

describe("restricted permission denial notice", () => {
	beforeEach(() => {
		notifyWarningMock.mockClear();
	});

	afterEach(() => {
		unregisterAgentRuntimeScope("perm-test");
	});

	it("surfaces a warning toast when a restricted turn declines an ACP permission request", async () => {
		await ensureAgentRuntimeListeners();
		const sessionStore = createAgentSessionStore();
		const controller = createAgentSessionController(() => ({
			scopeId: "perm-test",
			sessionStore,
			refs: {
				activeConversationRef: { current: null },
				activeTabRef: { current: "sess-1" },
				knownSessionIdsRef: { current: new Set(["sess-1"]) },
				pendingPaperRefBySessionRef: { current: new Map() },
				pendingSessionEventsRef: { current: new Map() },
				pendingSubmissionSessionIdRef: { current: null },
				pendingTerminalEventsRef: { current: new Map() },
				sessionHistoryRef: { current: [] },
				submittingRef: { current: false },
				thinkParsersRef: { current: new Map() },
			},
			t: ((key: string, params?: Record<string, unknown>) =>
				params
					? `${key}:${JSON.stringify(params)}`
					: key) as unknown as TFunction<"agent", undefined>,
			setSessionHistory: vi.fn(),
			applyModelsEvent: vi.fn(),
			applyEffortEvent: vi.fn(),
			applyFastModeEvent: vi.fn(),
			setUsage: vi.fn(),
			setUsageBySession: vi.fn(),
			setAcpCommandsByAgent: vi.fn(),
			setAgentListenersReady: vi.fn(),
			setToolAskUserRequest: vi.fn(),
			setPhaseBySession: vi.fn(),
			setSteeringReady: vi.fn(),
		}));

		registerAgentRuntimeScope("perm-test", controller.toRuntimeListener());
		expect(statusCallback).not.toBeNull();

		statusCallback?.({
			sessionId: "sess-1",
			phase: PERMISSION_DECLINED_RESTRICTED_PHASE,
			detail: "Run shell command",
		});

		expect(notifyWarningMock).toHaveBeenCalledTimes(1);
		expect(notifyWarningMock).toHaveBeenCalledWith(
			'permission.restrictedDeclinedTitle:{"action":"Run shell command"}',
			expect.objectContaining({
				description: "permission.restrictedDeclinedHint",
				id: PERMISSION_DECLINED_RESTRICTED_PHASE,
			}),
		);

		statusCallback?.({
			sessionId: "sess-1",
			phase: PERMISSION_DECLINED_RESTRICTED_PHASE,
			detail: null,
		});
		expect(notifyWarningMock).toHaveBeenLastCalledWith(
			'permission.restrictedDeclinedTitle:{"action":"permission.defaultAction"}',
			expect.objectContaining({
				id: PERMISSION_DECLINED_RESTRICTED_PHASE,
			}),
		);
	});
});
