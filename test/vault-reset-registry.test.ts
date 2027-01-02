import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearPopoutVaultStores,
	registerPopoutVaultResets,
} from "@/app/bootstrap/popout-vault-reset";
import { messageSelectionStore } from "@/lib/agent/message-selection-store";
import { selectionNavigationStore } from "@/lib/agent/selection-navigation-state";
import {
	VaultResetRegistry,
	vaultResetRegistry,
} from "@/lib/lifecycle/vault-reset";
import {
	comparisonTranslationsStore,
	EMPTY_LAYOUT_TRANSLATE_JOB,
	publishComparisonTranslation,
} from "@/lib/pdf/layout/comparison-translations-store";
import {
	beginTexBuild,
	setTexDependencies,
	texBuildStore,
} from "@/lib/tex/build-state";
import {
	addTexComment,
	clearTexCommentsVaultState,
	flushTexComments,
	loadTexComments,
	texCommentStore,
} from "@/lib/tex/comment-store";
import {
	editorLintStore,
	pendingEditorLineJump,
} from "@/lib/tex/editor-lint-bridge";
import { setVaultPath } from "@/lib/vault/store";
import { offerVaultUndo, vaultUndoStore } from "@/lib/vault/undo-store";
import {
	clearNoteRenameRequest,
	noteRenameRequest,
	requestNoteRename,
} from "@/lib/workspace/paper-note-rename";
import {
	reloadOpenWritingFiles,
	writingFileReloadStore,
} from "@/lib/writing/history";
import {
	bumpWritingTreeRevision,
	clearWritingTreeVaultState,
	writingTreeStore,
} from "@/lib/writing/tree-target";

const fsMock = vi.hoisted(() => ({
	files: new Map<string, string>(),
	writes: [] as Array<{ path: string; content: string }>,
}));

vi.mock("@/lib/platform/tauri", () => ({
	isTauri: () => false,
	isMacOS: () => false,
	isMobileApp: () => false,
	getPlatformOS: () => "other",
}));

vi.mock("@/lib/vault/fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/vault/fs")>();
	return {
		...actual,
		readVaultFile: vi.fn(async (path: string) => {
			const hit = fsMock.files.get(path);
			if (hit == null) throw new Error(`ENOENT: ${path}`);
			return hit;
		}),
		writeVaultFile: vi.fn(async (path: string, content: string) => {
			fsMock.files.set(path, content);
			fsMock.writes.push({ path, content });
		}),
	};
});

beforeEach(() => {
	fsMock.files.clear();
	fsMock.writes.length = 0;
	clearTexCommentsVaultState();
	setVaultPath(null);
});

afterEach(() => {
	clearTexCommentsVaultState();
	setVaultPath(null);
});

describe("VaultResetRegistry", () => {
	it("filters handlers by scope, deduplicates by id, and isolates errors", () => {
		const registry = new VaultResetRegistry();
		const calls: string[] = [];

		const offAll = registry.register({
			id: "shared",
			scope: "all",
			reset: (ctx) => calls.push(`all:${ctx.scope}:${ctx.vaultId ?? ""}`),
		});
		registry.register({
			id: "broken",
			scope: "all",
			reset: () => {
				throw new Error("boom");
			},
		});
		registry.register({
			id: "main-only",
			scope: "main",
			reset: (ctx) => calls.push(`main:${ctx.keepAgentWindow ?? false}`),
		});
		registry.register({
			id: "popout-only",
			scope: "popout",
			reset: () => calls.push("popout"),
		});
		// Replacing an id updates the handler in place without duplicating it.
		const offAll2 = registry.register({
			id: "shared",
			scope: "all",
			reset: (ctx) => calls.push(`all-v2:${ctx.scope}:${ctx.vaultId ?? ""}`),
		});
		// Disposing the superseded token must not remove the replacement.
		offAll();

		registry.run({ scope: "popout", vaultId: "/vault-a" });
		expect(calls).toEqual(["all-v2:popout:/vault-a", "popout"]);

		calls.length = 0;
		registry.run({
			scope: "main",
			vaultId: "/vault-b",
			keepAgentWindow: true,
		});
		expect(calls).toEqual(["all-v2:main:/vault-b", "main:true"]);

		offAll2();
		expect(registry.list().map((entry) => entry.id)).toEqual([
			"broken",
			"main-only",
			"popout-only",
		]);
	});
});

describe("unified popout & domain store resets", () => {
	it("dismisses active vault undo and clears all newly wired cross-vault stores", () => {
		vaultResetRegistry.clear();
		const unregister = registerPopoutVaultResets();
		const undoSpy = vi.fn();
		const settledSpy = vi.fn();

		try {
			offerVaultUndo("Deleted paper A", undoSpy, 8000);
			publishComparisonTranslation("view-1", {
				job: EMPTY_LAYOUT_TRANSLATE_JOB,
				output: new Uint8Array([1, 2, 3]),
			});
			beginTexBuild("/vault-a/paper/main.tex");
			setTexDependencies("/vault-a/paper/main.tex", [
				"/vault-a/paper/sec1.tex",
			]);
			editorLintStore.setState({
				current: {
					path: "/vault-a/paper/main.tex",
					diagnostics: [],
					jump: () => {},
					jumpToLine: () => {},
				},
			});
			pendingEditorLineJump.setState({
				path: "/vault-a/paper/main.tex",
				line: 42,
			});
			messageSelectionStore.getState().enter("session-a", "msg-1");
			selectionNavigationStore.setState({
				store: {} as never,
				messageId: "msg-1",
				tabId: "tab-1",
				nonce: 9,
				onSettled: settledSpy,
			});
			reloadOpenWritingFiles();
			const reloadTokenBefore = writingFileReloadStore.getState().token;

			clearPopoutVaultStores("/vault-a");

			expect(vaultUndoStore.getState().entry).toBeNull();
			expect(vaultUndoStore.getState().busy).toBe(false);
			expect(undoSpy).not.toHaveBeenCalled();

			expect(comparisonTranslationsStore.getState()).toEqual({});
			expect(texBuildStore.getState()).toEqual({
				byRoot: {},
				dependencies: {},
			});
			expect(editorLintStore.getState().current).toBeNull();
			expect(pendingEditorLineJump.getState()).toEqual({ path: "", line: 0 });
			expect(messageSelectionStore.getState().scopeKey).toBeNull();
			expect(messageSelectionStore.getState().selectedIds.size).toBe(0);
			expect(selectionNavigationStore.getState()).toEqual({
				store: undefined,
				messageId: null,
				tabId: null,
				nonce: 9,
				onSettled: undefined,
			});
			expect(writingFileReloadStore.getState()).toEqual({
				path: "",
				token: reloadTokenBefore,
			});
		} finally {
			unregister();
		}
	});

	it("clears main-scoped writingTreeStore and noteRenameRequest while preserving monotonic revision", () => {
		bumpWritingTreeRevision();
		const revBefore = writingTreeStore.getState().revision;
		writingTreeStore.setState({
			target: { path: "/vault-a/main.tex", name: "main.tex", kind: "file" },
			deleteRequest: {
				path: "/vault-a/old.tex",
				name: "old.tex",
				kind: "file",
			},
		});
		requestNoteRename("panel-1");

		clearWritingTreeVaultState();
		clearNoteRenameRequest();

		expect(writingTreeStore.getState()).toEqual({
			target: null,
			deleteRequest: null,
			revision: revBefore,
		});
		expect(noteRenameRequest.getState()).toEqual({ panelId: null });
	});
});

describe("texCommentStore vault flush and isolation", () => {
	it("flushes dirty Vault A comments before switching to Vault B and prevents cross-vault merge", async () => {
		setVaultPath("/vault-a");
		await loadTexComments();

		const threadA = addTexComment(
			"paper/main.tex",
			"Hello LaTeX world",
			0,
			5,
			"Vault A note",
		);
		expect(threadA).not.toBeNull();
		expect(texCommentStore.getState().threads).toHaveLength(1);
		// Debounced write has not fired yet.
		expect(fsMock.writes).toHaveLength(0);

		// Orderly vault switch flushes via prepareLeave BEFORE reset & switch.
		const flushed = await flushTexComments();
		expect(flushed).toBe(true);
		expect(fsMock.writes).toHaveLength(1);
		expect(fsMock.writes[0]?.path).toBe("/vault-a/.agentero/tex-comments.json");
		expect(JSON.parse(fsMock.writes[0]?.content ?? "{}").threads).toHaveLength(
			1,
		);

		// Vault reset drops Vault A threads in memory before Vault B activates.
		clearTexCommentsVaultState();
		expect(texCommentStore.getState().threads).toEqual([]);

		setVaultPath("/vault-b");
		// Adding a comment in Vault B even before `loadTexComments()` must never
		// carry Vault A threads into Vault B's sidecar.
		const threadB = addTexComment(
			"thesis/ch1.tex",
			"Fresh chapter",
			0,
			5,
			"Vault B note",
		);
		expect(threadB).not.toBeNull();
		expect(texCommentStore.getState().threads).toHaveLength(1);
		expect(texCommentStore.getState().threads[0]?.messages[0]?.body).toBe(
			"Vault B note",
		);

		await flushTexComments();
		const vaultBWrite = fsMock.writes.find(
			(w) => w.path === "/vault-b/.agentero/tex-comments.json",
		);
		expect(vaultBWrite).toBeDefined();
		const parsedB = JSON.parse(vaultBWrite?.content ?? "{}");
		expect(parsedB.threads).toHaveLength(1);
		expect(parsedB.threads[0].messages[0].body).toBe("Vault B note");
	});
});
