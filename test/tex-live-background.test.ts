import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";

const commands = vi.hoisted(() => ({
	rtexStart: vi.fn(async () => ({
		status: "ok" as const,
		data: {
			sessionId: "session-1",
			projectRoot: "/vault/proj",
			mainFile: "main.tex",
		},
	})),
	rtexSetDocument: vi.fn(async () => ({ status: "ok" as const, data: null })),
	rtexEdit: vi.fn(async () => ({ status: "ok" as const, data: null })),
	rtexPauseBackground: vi.fn(async () => ({
		status: "ok" as const,
		data: null,
	})),
	rtexRequestLayout: vi.fn(async () => ({
		status: "ok" as const,
		data: null,
	})),
	rtexStop: vi.fn(async () => ({ status: "ok" as const, data: null })),
}));
vi.mock("@/generated/bindings", () => ({ commands }));
vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => true }));

import {
	noteTexLiveLayout,
	registerTexLiveEditor,
	startTexLiveSession,
	texLiveApplyUpdate,
} from "@/lib/tex-live/session";

const root = "/vault/proj/main.tex";

function typedOnce(state: EditorState) {
	const transaction = state.update({
		changes: { from: 0, insert: "x" },
	});
	// Only the view is opaque here: the helper uses it as a WeakMap key.
	return {
		state: transaction.state,
		update: transaction as never,
		view: {} as never,
	};
}

describe("live preview background passes", () => {
	it("holds the full-document pass while typing and releases it when idle", async () => {
		vi.useFakeTimers();
		try {
			registerTexLiveEditor(root, {
				getText: () => "\\section{Intro}",
			});
			const session = await startTexLiveSession(root, "/vault");
			const state = EditorState.create({ doc: "\\section{Intro}" });

			const beforeLayout = typedOnce(state);
			texLiveApplyUpdate(root, beforeLayout.view, beforeLayout.update);
			expect(commands.rtexPauseBackground).not.toHaveBeenCalled();

			noteTexLiveLayout(session.id);
			const first = typedOnce(state);
			texLiveApplyUpdate(root, first.view, first.update);
			expect(commands.rtexPauseBackground).toHaveBeenCalledTimes(1);
			expect(commands.rtexPauseBackground).toHaveBeenLastCalledWith(
				session.id,
				true,
			);

			const second = typedOnce(state);
			texLiveApplyUpdate(root, second.view, second.update);
			expect(commands.rtexPauseBackground).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(1_300);
			expect(commands.rtexPauseBackground).toHaveBeenCalledTimes(2);
			expect(commands.rtexPauseBackground).toHaveBeenLastCalledWith(
				session.id,
				false,
			);
		} finally {
			vi.useRealTimers();
		}
	});
});
