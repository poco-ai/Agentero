import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsMocks = vi.hoisted(() => ({
	exists: vi.fn(),
	readDir: vi.fn(),
	readFile: vi.fn(),
	readTextFile: vi.fn(),
	stat: vi.fn(),
}));

const pdfEngineMocks = vi.hoisted(() => ({
	withBackgroundPdfDocument: vi.fn(),
}));

const hostMocks = vi.hoisted(() => ({
	getLatexArtifacts: vi.fn(),
}));

const platform = vi.hoisted(() => ({
	isTauri: true,
}));

vi.mock("@tauri-apps/plugin-fs", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tauri-apps/plugin-fs")>()),
	exists: fsMocks.exists,
	readDir: fsMocks.readDir,
	readFile: fsMocks.readFile,
	readTextFile: fsMocks.readTextFile,
	stat: fsMocks.stat,
}));

vi.mock("@/lib/platform/tauri", async () => ({
	...(await import("./helpers/tauri")).makeTauriPlatform(),
	isTauri: () => platform.isTauri,
}));

vi.mock("@/lib/pdf/background-engine", () => ({
	withBackgroundPdfDocument: pdfEngineMocks.withBackgroundPdfDocument,
}));

vi.mock("@/lib/tex/host", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/tex/host")>()),
	getLatexArtifacts: hostMocks.getLatexArtifacts,
}));

import {
	findCanonicalPaperPdfPath,
	findLocalPdfPath,
	localBytesToViewerSource,
	localFileToArrayBuffer,
	resetMediaReadStateForTests,
} from "@/lib/paper/media";
import {
	cancelLibraryThumbnailTasks,
	loadLibraryThumbnail,
	resetLibraryThumbnailsForTests,
} from "@/lib/pdf/library-thumbnail";
import { resolveTexPdfPath } from "@/lib/tex/compile-store";
import { readVaultBytes, readVaultFile, vaultPathIsFile } from "@/lib/vault/fs";
import { setVaultPath } from "@/lib/vault/store";

describe("paper directory scanning and PDF reader guards (#1474)", () => {
	beforeEach(() => {
		platform.isTauri = true;
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-25T10:00:00Z"));
		vi.clearAllMocks();
		resetMediaReadStateForTests();
		resetLibraryThumbnailsForTests();
	});

	afterEach(() => {
		resetLibraryThumbnailsForTests();
		resetMediaReadStateForTests();
		setVaultPath(null);
		vi.useRealTimers();
	});

	it("skips directory paths in PDF/text readers without invoking readFile or readTextFile", async () => {
		const paperDirA =
			"/home/zqf/agentero-lark/papers/定位与建图/地图定位与地点识别/1812.03506";
		const paperDirB =
			"/home/zqf/agentero-lark/papers/Loc-Mapping/Odometry/10_1007_s11263-022-01659-9";

		fsMocks.stat.mockResolvedValue({
			isFile: false,
			isDirectory: true,
			size: 4096,
		});

		expect(await vaultPathIsFile(paperDirA)).toBe(false);
		expect(await localFileToArrayBuffer(paperDirA)).toBeNull();
		expect(
			await localBytesToViewerSource(paperDirB, "application/pdf"),
		).toBeNull();
		await expect(readVaultBytes(paperDirA)).rejects.toThrow(/directory/i);
		await expect(readVaultFile(paperDirB)).rejects.toThrow(/directory/i);

		expect(fsMocks.readFile).not.toHaveBeenCalled();
		expect(fsMocks.readTextFile).not.toHaveBeenCalled();
	});

	it("falls back to real PDF files when canonical {id}.pdf path is a directory", async () => {
		const paperDir = "/vault/papers/Loc-Mapping/1812.03506";
		const canonicalDir = `${paperDir}/1812.03506.pdf`;
		const actualPdf = `${paperDir}/paper.pdf`;

		fsMocks.exists.mockResolvedValue(true);
		fsMocks.stat.mockImplementation(async (target: string) => ({
			isFile: target === actualPdf,
			isDirectory: target === canonicalDir || target === paperDir,
			size: target === actualPdf ? 1024 : 4096,
		}));
		fsMocks.readDir.mockResolvedValue([
			{ name: "1812.03506.pdf", isFile: false, isDirectory: true },
			{ name: "source", isFile: false, isDirectory: true },
			{ name: "metadata.json", isFile: true, isDirectory: false },
			{ name: "NOTES.md", isFile: true, isDirectory: false },
			{ name: "paper.pdf", isFile: true, isDirectory: false },
		]);

		expect(await findLocalPdfPath(paperDir)).toBe(actualPdf);
		expect(await findCanonicalPaperPdfPath(paperDir)).toBe(actualPdf);
	});

	it("does not return a directory path from resolveTexPdfPath when artifact lookup fails", async () => {
		const paperDir =
			"/home/zqf/agentero-lark/papers/定位与建图/地图定位与地点识别/1812.03506";
		hostMocks.getLatexArtifacts.mockRejectedValueOnce(
			new Error("not a tex root"),
		);

		await expect(resolveTexPdfPath(paperDir)).rejects.toThrow("not a tex root");
	});

	it("deduplicates concurrent reads and rate-limits repeated failed PDF byte reads", async () => {
		const brokenPdf = "/vault/papers/corrupt/corrupt.pdf";
		fsMocks.stat.mockResolvedValue({
			isFile: true,
			isDirectory: false,
			size: 512,
		});
		fsMocks.readFile.mockRejectedValue(new Error("permission denied"));

		const [first, second] = await Promise.all([
			localFileToArrayBuffer(brokenPdf),
			localFileToArrayBuffer(brokenPdf),
		]);
		expect(first).toBeNull();
		expect(second).toBeNull();
		expect(fsMocks.readFile).toHaveBeenCalledTimes(1);

		// Immediate retry within backoff window is suppressed without hitting disk.
		expect(await localFileToArrayBuffer(brokenPdf)).toBeNull();
		expect(fsMocks.readFile).toHaveBeenCalledTimes(1);

		// Once backoff expires, a newly landed file can be read normally.
		vi.advanceTimersByTime(2_500);
		fsMocks.readFile.mockResolvedValueOnce(new Uint8Array([0x25, 0x50, 0x44]));
		const recovered = await localFileToArrayBuffer(brokenPdf);
		expect(recovered?.byteLength).toBe(3);
		expect(fsMocks.readFile).toHaveBeenCalledTimes(2);
	});

	it("deduplicates and rate-limits failed library thumbnail scans for directory-based vaults", async () => {
		const paperDir = "/vault/papers/Odometry/10_1007_s11263-022-01659-9";
		fsMocks.readDir.mockResolvedValue([
			{ name: "source", isFile: false, isDirectory: true },
			{ name: "metadata.json", isFile: true, isDirectory: false },
			{ name: "NOTES.md", isFile: true, isDirectory: false },
		]);

		const controllerA = new AbortController();
		const controllerB = new AbortController();
		const [resA, resB] = await Promise.all([
			loadLibraryThumbnail(paperDir, controllerA.signal),
			loadLibraryThumbnail(paperDir, controllerB.signal),
		]);
		expect(resA).toBeNull();
		expect(resB).toBeNull();
		expect(fsMocks.readDir).toHaveBeenCalledTimes(1);

		// Re-scanning during cooldown does not re-list or re-read the directory.
		const resC = await loadLibraryThumbnail(
			paperDir,
			new AbortController().signal,
		);
		expect(resC).toBeNull();
		expect(fsMocks.readDir).toHaveBeenCalledTimes(1);

		// After cooldown, a newly downloaded PDF renders cleanly.
		vi.advanceTimersByTime(16_000);
		const pdfPath = `${paperDir}/main.pdf`;
		const expectedBlob = new Blob(["jpeg"], { type: "image/jpeg" });
		fsMocks.readDir.mockResolvedValueOnce([
			{ name: "main.pdf", isFile: true, isDirectory: false },
		]);
		fsMocks.stat.mockResolvedValue({
			isFile: true,
			isDirectory: false,
			size: 2048,
			mtime: new Date("2026-12-25T09:00:00Z"),
		});
		fsMocks.readFile.mockResolvedValueOnce(new Uint8Array([1, 2, 3, 4]));
		pdfEngineMocks.withBackgroundPdfDocument.mockResolvedValueOnce(
			expectedBlob,
		);

		const cover = await loadLibraryThumbnail(
			paperDir,
			new AbortController().signal,
		);
		expect(cover).toBe(expectedBlob);
		expect(pdfPath).toContain("main.pdf");
		expect(fsMocks.readFile).toHaveBeenCalledTimes(1);
	});

	it("cancels queued and active thumbnail scan tasks when the vault is switched or removed", async () => {
		setVaultPath("/vault-a");

		let activeRenderSignal: AbortSignal | undefined;
		let releaseActiveRender!: () => void;
		const renderGate = new Promise<void>((resolve) => {
			releaseActiveRender = resolve;
		});

		fsMocks.readDir.mockImplementation(async (dir: string) => [
			{ name: `${dir.split("/").pop()}.pdf`, isFile: true, isDirectory: false },
		]);
		fsMocks.stat.mockResolvedValue({
			isFile: true,
			isDirectory: false,
			size: 1024,
			mtime: new Date("2026-12-25T09:00:00Z"),
		});
		fsMocks.readFile.mockResolvedValue(new Uint8Array([1, 2, 3, 4]));
		pdfEngineMocks.withBackgroundPdfDocument.mockImplementation(
			async (_file: unknown, signal: AbortSignal | undefined) => {
				activeRenderSignal = signal;
				await renderGate;
				return new Blob(["cover"], { type: "image/jpeg" });
			},
		);

		const jobs = Array.from({ length: 6 }, (_, index) =>
			loadLibraryThumbnail(
				`/vault-a/papers/topic/paper-${index}`,
				new AbortController().signal,
			),
		);

		// Allow concurrency=2 active tasks to start while the remaining 4 wait in queue.
		await vi.advanceTimersByTimeAsync(0);

		// Removing / closing the vault cancels queued items immediately and aborts active renders.
		setVaultPath(null);
		releaseActiveRender();

		const results = await Promise.all(jobs);
		expect(results).toEqual([null, null, null, null, null, null]);
		expect(activeRenderSignal?.aborted).toBe(true);
		// Queued items 2..5 were dropped before opening PDFium documents.
		expect(
			pdfEngineMocks.withBackgroundPdfDocument.mock.calls.length,
		).toBeLessThanOrEqual(2);

		cancelLibraryThumbnailTasks();
	});
});
