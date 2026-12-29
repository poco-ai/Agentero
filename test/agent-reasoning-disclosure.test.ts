// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatTranscript } from "@/components/agent/chat-transcript";
import { agentSessionStore } from "@/lib/agent/agent-session-store";

vi.mock("react-i18next", () => ({
	initReactI18next: { type: "3rdParty", init: () => undefined },
	useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/agent/rendering/message-response", () => ({
	MessageResponse: ({ children }: { children: string }) => children,
}));

afterEach(() => {
	agentSessionStore.getState().setLines([]);
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

describe("reasoning disclosure", () => {
	async function setup() {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const noop = () => {};
		await act(() =>
			root.render(
				createElement(ChatTranscript, {
					activeTabId: "draft",
					hydratingSessionId: null,
					activeTabIsRunning: true,
					submitting: false,
					switching: false,
					editingLineId: null,
					editingText: "",
					editTextareaRef: { current: null },
					editCompositionProps: {
						onCompositionStart: noop,
						onCompositionEnd: noop,
						onKeyUp: noop,
					},
					isEditBlockedByIme: () => false,
					onEditingTextChange: noop,
					onCancelEditing: noop,
					onResendEdited: noop,
					onStartEditing: noop,
				}),
			),
		);
		const render = (streaming: boolean, text: string) =>
			act(() =>
				agentSessionStore.getState().setLines([
					{
						kind: "agent",
						id: "turn",
						streaming,
						parts: [{ type: "reasoning", id: "step", text }],
					},
				]),
			);
		const toggle = () =>
			host.querySelector<HTMLButtonElement>(
				"[data-slot=trace-collapsible-trigger]",
			);
		const expanded = () => toggle()?.getAttribute("aria-expanded");
		return {
			render,
			toggle,
			expanded,
			host,
			unmount: () => act(() => root.unmount()),
		};
	}

	it("keeps the summary compact and respects an explicit expansion after completion", async () => {
		const { render, toggle, expanded, host, unmount } = await setup();
		try {
			await render(true, "Reading");
			expect(expanded()).toBe("false");
			await act(() => toggle()?.click());
			expect(expanded()).toBe("true");
			await render(false, "Reading complete");
			expect(expanded()).toBe("true");
			expect(host.textContent).toContain("Reading complete");
		} finally {
			await unmount();
		}
	});

	it("keeps the user's collapsed state while reasoning continues", async () => {
		const { render, toggle, expanded, unmount } = await setup();
		try {
			await render(true, "Reading");
			await act(() => toggle()?.click());
			await act(() => toggle()?.click());
			await render(true, "Reading more");
			expect(expanded()).toBe("false");
			await render(false, "Reading complete");
			expect(expanded()).toBe("false");
		} finally {
			await unmount();
		}
	});
});
