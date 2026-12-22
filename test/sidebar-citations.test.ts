import { beforeEach, expect, it, vi } from "vitest";
import {
	resolveAgentReference,
	vaultRelativeReference,
} from "@/lib/workspace/agent-reference";
import { openSidebarCitation } from "@/lib/workspace/sidebar-citations";

const mocks = vi.hoisted(() => ({
	vault: "/vault",
	generation: 0,
	read: vi.fn(async () => ({ pdfBytes: new ArrayBuffer(1) })),
	open: vi.fn(),
	external: vi.fn(),
	notify: vi.fn(),
	jump: vi.fn(),
	resolve: vi.fn(),
}));
vi.mock("@/lib/vault/store", () => ({
	getVaultPath: () => mocks.vault,
	vaultLoadGeneration: () => mocks.generation,
}));
vi.mock("@/lib/agent/api", () => ({ resolvePdfCitation: mocks.resolve }));
vi.mock("@/lib/platform/notify", () => ({ notifyError: mocks.notify }));
vi.mock("@/lib/workspace/sidebar-files", async (original) => ({
	...(await original<typeof import("@/lib/workspace/sidebar-files")>()),
	readSidebarFile: mocks.read,
	sidebarPaperPdf: async () => null,
	sidebarPdfPageCount: async () => 10,
}));
vi.mock("@/lib/workspace/viewer-actions", () => ({
	openCitation: mocks.external,
	citationResolveFailedMessage: () => "unresolved citation",
	citationNavigationTarget: (target: { pageIndex: number }) => ({
		page: target.pageIndex + 1,
	}),
}));
vi.mock("@/lib/workspace/sidebar-tabs", () => ({
	openOrActivateSidebarTarget: mocks.open,
}));
vi.mock("@/lib/pdf/pending-pdf-page", () => ({
	beginPdfNavigation: (view: string) => view,
	completePdfNavigation: mocks.jump,
}));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.vault = "/vault";
	mocks.generation = 0;
	mocks.open.mockImplementation((_target, options) => {
		if (!options.canOpen()) return Promise.resolve(undefined);
		options.onOpen("view-right-pdf");
		return Promise.resolve("view-right-pdf");
	});
});

it("keeps the last valid click when resolution completes out of order", async () => {
	let finishFirst!: (value: { pageIndex: number }) => void;
	mocks.resolve.mockReturnValueOnce(
		new Promise((resolve) => {
			finishFirst = resolve;
		}),
	);
	mocks.resolve.mockResolvedValueOnce({ pageIndex: 8 });
	const first = openSidebarCitation("papers/paper.pdf#figure=1");
	await openSidebarCitation("papers/paper.pdf#figure=2");
	finishFirst({ pageIndex: 2 });
	await first;
	expect(mocks.jump.mock.calls).toEqual([["view-right-pdf", { page: 9 }]]);
	expect(mocks.open).toHaveBeenCalledOnce();
});

it("drops an in-flight result after a Vault change, even when returning to the same path", async () => {
	let finish!: (value: { pageIndex: number }) => void;
	mocks.resolve.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	const opening = openSidebarCitation("papers/paper.pdf#figure=1");
	mocks.generation += 2;
	finish({ pageIndex: 2 });
	await opening;
	expect(mocks.open).not.toHaveBeenCalled();
});

it("leaves the active tab unchanged on a denied target and sends web links to the existing opener", async () => {
	mocks.read.mockRejectedValueOnce(new Error("denied"));
	await openSidebarCitation("report.html");
	await openSidebarCitation("https://example.org/page");
	expect(mocks.notify).toHaveBeenCalledWith("denied");
	expect(mocks.open).not.toHaveBeenCalled();
	expect(mocks.external).toHaveBeenCalledWith("https://example.org/page");
});

it("does not activate a tab for an out-of-range page", async () => {
	await openSidebarCitation("paper.pdf#page=11");
	expect(mocks.open).not.toHaveBeenCalled();
	expect(mocks.notify).toHaveBeenCalledWith("unresolved citation");
});

it("opens a Vault-rooted slash path in the sidebar with its page jump", async () => {
	await openSidebarCitation("/papers/demo/main.pdf#page=2");
	expect(mocks.open).toHaveBeenCalledOnce();
	expect(mocks.open.mock.calls[0]?.[0]).toEqual({
		kind: "pdf",
		vaultRelPath: "papers/demo/main.pdf",
	});
	expect(mocks.jump).toHaveBeenCalledWith("view-right-pdf", { page: 2 });
});

it("normalizes Vault absolute and Vault-rooted references to one path", () => {
	expect(vaultRelativeReference("/vault", "/papers/demo/main.pdf")).toBe(
		"papers/demo/main.pdf",
	);
	expect(
		resolveAgentReference("/vault/papers/demo/main.pdf#page=2", "/vault"),
	).toEqual({
		kind: "vault",
		vaultRelPath: "papers/demo/main.pdf",
		fragment: "page=2",
		href: "papers/demo/main.pdf#page=2",
	});
	expect(
		resolveAgentReference(
			"/vault/papers/Quantum%20Error/main.pdf#figure=4",
			"/vault",
		),
	).toEqual({
		kind: "vault",
		vaultRelPath: "papers/Quantum Error/main.pdf",
		fragment: "figure=4",
		href: "papers/Quantum Error/main.pdf#figure=4",
	});
});

it("keeps evidence and web references destination-neutral", () => {
	expect(resolveAgentReference("agentero://cite/payload", "/vault")).toEqual({
		kind: "evidence",
		href: "agentero://cite/payload",
	});
	expect(resolveAgentReference("https://example.org/page", "/vault")).toEqual({
		kind: "web",
		href: "https://example.org/page",
	});
});

it("rejects drive paths outside the Vault", () => {
	expect(vaultRelativeReference("/vault", "D:/other/paper.pdf")).toBeNull();
});
