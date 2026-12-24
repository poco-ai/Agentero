import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	openPlazaMentionPath: vi.fn(),
	openOrActivateSidebarTarget: vi.fn(async () => "view"),
	focusSidebarFilesPath: vi.fn(),
	sidebarFileTarget: vi.fn(),
	sidebarPaperPdf: vi.fn(),
	readSidebarFile: vi.fn(),
	sidebarVaultRelative: vi.fn(),
	notifyError: vi.fn(),
}));

vi.mock("@/i18n", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/lib/core/error", () => ({
	errorText: (error: unknown) => String(error),
}));
vi.mock("@/lib/platform/notify", () => ({ notifyError: mocks.notifyError }));
vi.mock("@/lib/workspace/actions/plaza-mention", () => ({
	openPlazaMentionPath: mocks.openPlazaMentionPath,
}));
vi.mock("@/lib/workspace/sidebar-tabs", () => ({
	openOrActivateSidebarTarget: mocks.openOrActivateSidebarTarget,
	focusSidebarFilesPath: mocks.focusSidebarFilesPath,
}));
vi.mock("@/lib/vault/store", () => ({
	getVaultPath: () => "/vault",
	vaultStore: {
		getState: () => ({
			vaultDirPaths: ["papers", "papers/attention", "notes"],
		}),
	},
}));
vi.mock("@/lib/workspace/sidebar-files", () => ({
	sidebarFileTarget: mocks.sidebarFileTarget,
	sidebarPaperPdf: mocks.sidebarPaperPdf,
	readSidebarFile: mocks.readSidebarFile,
	sidebarVaultRelative: mocks.sidebarVaultRelative,
}));

import { openMentionTarget } from "@/lib/workspace/actions/mention-open";

const notesFile = { markdown: "# Notes" };
const pdfFile = { pdfBytes: new ArrayBuffer(0) };

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockClear();
	mocks.sidebarFileTarget.mockImplementation((_vault: string, path: string) =>
		path.endsWith(".pdf")
			? { kind: "pdf" as const, vaultRelPath: path }
			: path.endsWith(".md")
				? { kind: "notes" as const, vaultRelPath: path }
				: null,
	);
	mocks.sidebarPaperPdf.mockImplementation(
		async (_vault: string, path: string) =>
			path === "papers/attention"
				? {
						kind: "pdf" as const,
						vaultRelPath: "papers/attention/attention.pdf",
					}
				: null,
	);
	mocks.readSidebarFile.mockImplementation(
		async (_vault: string, target: { kind: string }) =>
			target.kind === "pdf" ? pdfFile : notesFile,
	);
	mocks.sidebarVaultRelative.mockImplementation(
		(_vault: string, path: string) => path,
	);
});

describe("openMentionTarget", () => {
	it("opens plaza references in the Plaza tab", () => {
		openMentionTarget("agentero:plaza/arxiv-rec/2409.12345");
		openMentionTarget("agentero:plaza/arxiv-rec/2409.12345");

		expect(mocks.openPlazaMentionPath).toHaveBeenCalledTimes(2);
		expect(mocks.openOrActivateSidebarTarget).not.toHaveBeenCalled();
	});

	it("opens vault files with preview data in the right rail", async () => {
		openMentionTarget("papers/attention/NOTES.md");

		await vi.waitFor(() =>
			expect(mocks.openOrActivateSidebarTarget).toHaveBeenCalled(),
		);
		expect(mocks.sidebarFileTarget).toHaveBeenCalledWith(
			"/vault",
			"papers/attention/NOTES.md",
		);
		expect(mocks.openOrActivateSidebarTarget).toHaveBeenCalledWith(
			{ kind: "notes", vaultRelPath: "papers/attention/NOTES.md" },
			{ file: notesFile },
		);
		expect(mocks.openPlazaMentionPath).not.toHaveBeenCalled();
	});

	it("resolves a paper folder to its PDF preview", async () => {
		openMentionTarget("papers/attention");

		await vi.waitFor(() =>
			expect(mocks.openOrActivateSidebarTarget).toHaveBeenCalled(),
		);
		expect(mocks.sidebarPaperPdf).toHaveBeenCalledWith(
			"/vault",
			"papers/attention",
		);
		expect(mocks.openOrActivateSidebarTarget).toHaveBeenCalledWith(
			{ kind: "pdf", vaultRelPath: "papers/attention/attention.pdf" },
			{ file: pdfFile },
		);
	});

	it("opens the files tab focused on a plain folder", async () => {
		openMentionTarget("notes");

		await vi.waitFor(() =>
			expect(mocks.openOrActivateSidebarTarget).toHaveBeenCalledWith({
				kind: "files",
			}),
		);
		expect(mocks.focusSidebarFilesPath).toHaveBeenCalledWith("notes");
	});

	it("ignores empty paths", async () => {
		openMentionTarget("   ");
		openMentionTarget(null);
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(mocks.openOrActivateSidebarTarget).not.toHaveBeenCalled();
		expect(mocks.focusSidebarFilesPath).not.toHaveBeenCalled();
		expect(mocks.openPlazaMentionPath).not.toHaveBeenCalled();
	});
});
