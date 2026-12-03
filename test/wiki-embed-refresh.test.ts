import { describe, expect, it, vi } from "vitest";
import {
	notifyWikiEmbedTargets,
	subscribeWikiEmbedTarget,
} from "@/lib/wiki/embed-refresh";
import {
	bumpWikiIndexRevision,
	setExternalRenameRepairing,
	subscribeWikiEmbedRetry,
} from "@/lib/wiki/store";

vi.mock("@/lib/lifecycle/refresh-wave", () => ({
	noteWikiPath: vi.fn(),
	registerWikiRevisionBump: vi.fn(),
	clearRefreshWave: vi.fn(),
}));
vi.mock("@/lib/wiki", () => ({
	rebuildWikiIndex: vi.fn(async () => ({ added: 0, removed: 0 })),
}));
vi.mock("@/lib/vault/store", () => ({
	getVaultPath: vi.fn(() => "/vault"),
}));

describe("wiki embed target refresh", () => {
	it("notifies only embeds resolved to the changed target", () => {
		const onA = vi.fn();
		const onB = vi.fn();
		const unsubscribeA = subscribeWikiEmbedTarget("/vault/notes/A.md", onA);
		const unsubscribeB = subscribeWikiEmbedTarget("/vault/notes/B.md", onB);

		notifyWikiEmbedTargets(["/vault/notes/A.md"]);

		expect(onA).toHaveBeenCalledTimes(1);
		expect(onB).not.toHaveBeenCalled();
		unsubscribeA();
		unsubscribeB();
	});

	it("normalizes watcher path separators and casing", () => {
		const listener = vi.fn();
		const unsubscribe = subscribeWikiEmbedTarget(
			"/Vault/Notes/Target.md",
			listener,
		);

		notifyWikiEmbedTargets(["\\vault\\notes\\target.MD"]);

		expect(listener).toHaveBeenCalledTimes(1);
		unsubscribe();
	});

	it("stops notifying an embed after it unsubscribes", () => {
		const listener = vi.fn();
		const unsubscribe = subscribeWikiEmbedTarget(
			"/vault/notes/Target.md",
			listener,
		);
		unsubscribe();

		notifyWikiEmbedTargets(["/vault/notes/Target.md"]);

		expect(listener).not.toHaveBeenCalled();
	});
});

describe("wiki embed retry on index rebuild", () => {
	it("retries a failed embed once the index is rebuilt", () => {
		const retry = vi.fn();
		const unsubscribe = subscribeWikiEmbedRetry(() => true, retry);

		bumpWikiIndexRevision();

		expect(retry).toHaveBeenCalledTimes(1);
		unsubscribe();
	});

	it("leaves an embed that already rendered alone", () => {
		const retry = vi.fn();
		let retryable = true;
		const unsubscribe = subscribeWikiEmbedRetry(() => retryable, retry);

		bumpWikiIndexRevision();
		expect(retry).toHaveBeenCalledTimes(1);

		retryable = false;
		bumpWikiIndexRevision();
		expect(retry).toHaveBeenCalledTimes(1);
		unsubscribe();
	});

	it("ignores wiki store changes that are not an index rebuild", () => {
		const retry = vi.fn();
		const unsubscribe = subscribeWikiEmbedRetry(() => true, retry);

		setExternalRenameRepairing(true);
		setExternalRenameRepairing(false);

		expect(retry).not.toHaveBeenCalled();
		unsubscribe();
	});

	it("stops retrying after it unsubscribes", () => {
		const retry = vi.fn();
		subscribeWikiEmbedRetry(() => true, retry)();

		bumpWikiIndexRevision();

		expect(retry).not.toHaveBeenCalled();
	});
});
