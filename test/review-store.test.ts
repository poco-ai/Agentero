import { beforeEach, describe, expect, it } from "vitest";
import {
	clearPendingDiffRequest,
	clearReviewVaultState,
	pendingStatusByAbsPath,
	reviewStore,
} from "@/lib/review/store";
import { openFileInSidebarDiff } from "@/lib/workspace/sidebar-tab-actions";

describe("reviewStore", () => {
	beforeEach(() => {
		clearReviewVaultState();
	});

	it("records and clears sidebar diff navigation requests with monotonic nonces", () => {
		openFileInSidebarDiff("notes/paper.md", {
			beforeSnapshotId: "before-id",
			afterSnapshotId: "after-id",
			focusChangesTab: true,
		});
		const first = reviewStore.getState().pendingDiffRequest;
		expect(first).not.toBeNull();
		expect(first?.relPath).toBe("notes/paper.md");
		expect(first?.beforeSnapshotId).toBe("before-id");
		expect(first?.afterSnapshotId).toBe("after-id");
		expect(first?.focusChangesTab).toBe(true);

		// Clearing with a stale nonce must not drop a newer request.
		openFileInSidebarDiff("thesis/main.tex");
		const second = reviewStore.getState().pendingDiffRequest;
		expect(second?.nonce).toBeGreaterThan(first?.nonce ?? 0);
		clearPendingDiffRequest(first?.nonce ?? 0);
		expect(reviewStore.getState().pendingDiffRequest?.relPath).toBe(
			"thesis/main.tex",
		);

		clearPendingDiffRequest(second?.nonce ?? 0);
		expect(reviewStore.getState().pendingDiffRequest).toBeNull();
	});

	it("maps pending review items to normalized absolute paths for file tree markers", () => {
		const map = pendingStatusByAbsPath("/Users/test/Vault", [
			{
				relPath: "notes/draft.md",
				status: "modified",
				addedLines: 3,
				removedLines: 1,
				addedWords: 12,
				removedWords: 4,
				beforeSnapshotId: "a",
				afterSnapshotId: "b",
				updatedAtMs: 100,
			},
			{
				relPath: "notes/new.md",
				status: "added",
				addedLines: 5,
				removedLines: 0,
				addedWords: 25,
				removedWords: 0,
				beforeSnapshotId: "empty",
				afterSnapshotId: "c",
				updatedAtMs: 200,
			},
		]);
		expect(map.get("/Users/test/Vault/notes/draft.md")).toBe("modified");
		expect(map.get("/Users/test/Vault/notes/new.md")).toBe("added");
		expect(map.size).toBe(2);
	});
});
