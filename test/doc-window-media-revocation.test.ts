// @vitest-environment happy-dom

import { act, createElement, type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	leaseBlobViewerSource,
	retainViewerSource,
	revokePdfViewerSource,
} from "@/lib/paper/media";

const h = vi.hoisted(() => ({
	loadDeferred: null as {
		resolve: (value: unknown) => void;
		promise: Promise<unknown>;
	} | null,
	revokedTabs: [] as Array<{
		pdfUrl?: string | null;
		imageUrl?: string | null;
	}>,
	params: {
		path: "/vault-a/figure.png",
		mode: "image" as const,
		vaultPath: null as string | null,
	},
	t: (key: string) => key,
	vaultHold: {
		claim: () => 1,
		current: () => 1,
		enqueue: (_t: number, fn: () => Promise<void>) => fn(),
		adopt: async () => {},
		holds: () => true,
		invalidate: () => {},
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: h.t }),
}));
vi.mock("@/lib/platform/tauri", () => ({
	isTauri: () => false,
	isMacOS: () => false,
	isMobileApp: () => false,
	getPlatformOS: () => "other",
}));
vi.mock("@/hooks/use-interactive-tasks", () => ({
	useInteractiveTasks: () => {},
}));
vi.mock("@/hooks/use-workspace-cli", () => ({
	useWorkspaceCli: () => {},
}));
vi.mock("@/hooks/use-native-select-all-guard", () => ({
	useNativeSelectAllGuard: () => {},
}));
vi.mock("@/hooks/use-save-on-window-close", () => ({
	useSaveOnWindowClose: () => {},
}));
vi.mock("@/hooks/use-overlay-registration", () => ({
	useAnyModalOverlayOpen: () => false,
}));
vi.mock("@/hooks/use-external-file-drop", () => ({
	useExternalFileDrop: () => {},
}));
vi.mock("@/hooks/use-vault-file-events", () => ({
	useVaultFileEvents: () => {},
}));
vi.mock("@/hooks/use-window-vault-hold", () => ({
	useWindowVaultHold: () => h.vaultHold,
	vaultPathsMatch: () => true,
}));
vi.mock("@/components/shell/traffic-light-spacer", () => ({
	TrafficLightSpacer: () => null,
}));
vi.mock("@/components/shell/window-controls", () => ({
	WindowControls: () => null,
}));
vi.mock("@/components/shell/window-header", () => ({
	WindowHeader: ({ children }: { children?: ReactNode }) =>
		createElement("div", null, children),
}));
vi.mock("@/components/shell/wiki-nav-provider", () => ({
	WikiNavProvider: ({ children }: { children?: ReactNode }) =>
		createElement("div", null, children),
}));
vi.mock("@/components/workspace/doc-view", () => ({
	DocView: () => createElement("div", { "data-testid": "doc-view" }),
}));
vi.mock("@/lib/shell/doc-window", () => ({
	openDocWindow: () => Promise.resolve(),
	readDocWindowParams: () => h.params,
	startDocMoveTarget: () => () => {},
}));
vi.mock("@/lib/workspace/tabs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/workspace/tabs")>();
	return {
		...actual,
		loadTabResources: vi.fn(() => {
			let resolve!: (value: unknown) => void;
			const promise = new Promise((r) => {
				resolve = r;
			});
			h.loadDeferred = { resolve, promise };
			return promise;
		}),
		revokeTabMediaSources: vi.fn((tab) => {
			if (tab) {
				h.revokedTabs.push({ pdfUrl: tab.pdfUrl, imageUrl: tab.imageUrl });
			}
		}),
	};
});

beforeEach(() => {
	h.loadDeferred = null;
	h.revokedTabs.length = 0;
});

afterEach(() => {
	document.body.innerHTML = "";
});

describe("DocWindowRoot blob URL lifecycle", () => {
	it("revokes loaded tab media when loadTabResources resolves after unmount (cancelled)", async () => {
		const { DocWindowRoot } = await import(
			"@/components/shell/doc-window-root"
		);
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(createElement(DocWindowRoot));
		});
		expect(h.loadDeferred).not.toBeNull();

		// Unmount before loadTabResources resolves.
		await act(async () => {
			root.unmount();
		});
		h.revokedTabs.length = 0;

		// Resolve the stale load with a blob URL.
		await act(async () => {
			h.loadDeferred?.resolve({
				kind: "file",
				title: "figure.png",
				mode: "image",
				paperMeta: null,
				pdfUrl: null,
				htmlUrl: null,
				imageUrl: "blob:stale-cancelled-image",
				notesPath: null,
				notesSeed: "",
				markdownSeed: "",
				loaded: true,
			});
			await Promise.resolve();
		});

		expect(h.revokedTabs).toContainEqual({
			pdfUrl: null,
			imageUrl: "blob:stale-cancelled-image",
		});
	});

	it("revokes active tab media on unmount after a normal load", async () => {
		const { DocWindowRoot } = await import(
			"@/components/shell/doc-window-root"
		);
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);

		await act(async () => {
			root.render(createElement(DocWindowRoot));
		});

		await act(async () => {
			h.loadDeferred?.resolve({
				kind: "file",
				title: "figure.png",
				mode: "image",
				paperMeta: null,
				pdfUrl: null,
				htmlUrl: null,
				imageUrl: "blob:active-image",
				notesPath: null,
				notesSeed: "",
				markdownSeed: "",
				loaded: true,
			});
			await Promise.resolve();
		});

		h.revokedTabs.length = 0;
		await act(async () => {
			root.unmount();
		});

		expect(h.revokedTabs).toContainEqual({
			pdfUrl: null,
			imageUrl: "blob:active-image",
		});
	});
	it("does not double-revoke replaced tab media under StrictMode", async () => {
		const { DocWindowRoot } = await import(
			"@/components/shell/doc-window-root"
		);
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);

		const deferreds: Array<{
			resolve: (value: unknown) => void;
			promise: Promise<unknown>;
		}> = [];
		const tabsMod = await import("@/lib/workspace/tabs");
		const origImpl = vi
			.mocked(tabsMod.loadTabResources)
			.getMockImplementation();
		vi.mocked(tabsMod.loadTabResources).mockImplementation(() => {
			let resolve!: (value: unknown) => void;
			const promise = new Promise((r) => {
				resolve = r;
			});
			deferreds.push({ resolve, promise });
			h.loadDeferred = { resolve, promise };
			return promise;
		});

		try {
			await act(async () => {
				root.render(
					createElement(StrictMode, null, createElement(DocWindowRoot)),
				);
			});
			// StrictMode ran mount -> cleanup -> mount, so two loads started.
			// Resolve the active (last) load with a shared blob URL.
			const activeLoad = deferreds.at(-1);
			h.revokedTabs.length = 0;
			await act(async () => {
				activeLoad?.resolve({
					kind: "file",
					title: "figure.png",
					mode: "image",
					paperMeta: null,
					pdfUrl: null,
					htmlUrl: null,
					imageUrl: "blob:shared-2-lease",
					notesPath: null,
					notesSeed: "",
					markdownSeed: "",
					loaded: true,
				});
				await Promise.resolve();
			});

			// Resolving `next` replaces `placeholder` (no imageUrl) without any
			// premature revocation of the newly loaded shared blob URL.
			expect(
				h.revokedTabs.filter((t) => t.imageUrl === "blob:shared-2-lease"),
			).toHaveLength(0);

			// Unmounting under StrictMode must release this window's single lease once.
			h.revokedTabs.length = 0;
			await act(async () => {
				root.unmount();
			});
			expect(
				h.revokedTabs.filter((t) => t.imageUrl === "blob:shared-2-lease"),
			).toHaveLength(1);
		} finally {
			if (origImpl) {
				vi.mocked(tabsMod.loadTabResources).mockImplementation(origImpl);
			}
		}
	});
});

describe("leaseBlobViewerSource refcounting", () => {
	it("only revokes the underlying object URL when the final lease drops", () => {
		const createSpy = vi
			.spyOn(URL, "createObjectURL")
			.mockReturnValue("blob:leased-1");
		const revokeSpy = vi
			.spyOn(URL, "revokeObjectURL")
			.mockImplementation(() => {});
		try {
			const url = leaseBlobViewerSource(
				new Blob(["img"], { type: "image/png" }),
			);
			expect(url).toBe("blob:leased-1");
			retainViewerSource(url);

			revokePdfViewerSource(url);
			expect(revokeSpy).not.toHaveBeenCalled();

			revokePdfViewerSource(url);
			expect(revokeSpy).toHaveBeenCalledTimes(1);
			expect(revokeSpy).toHaveBeenCalledWith("blob:leased-1");
		} finally {
			createSpy.mockRestore();
			revokeSpy.mockRestore();
		}
	});
});
