import { beforeEach, describe, expect, it, vi } from "vitest";
import { findCanonicalPaperPdfPath } from "@/lib/paper/media";
import { setVaultPath } from "@/lib/vault/store";
import { loadTabResources } from "@/lib/workspace/tabs/resources";

type MockEntry =
	| {
			kind: "dir";
			children: Array<{ name: string; isFile: boolean; isDirectory: boolean }>;
	  }
	| { kind: "file"; bytes: Uint8Array };

const disk = new Map<string, MockEntry>();
const readFileCalls: string[] = [];

vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => true }));
vi.mock("@/lib/vault/scope", () => ({ ensureLocalFsScope: async () => {} }));
vi.mock("@/lib/paper/load-meta", () => ({
	loadPaperOpenBundle: vi.fn().mockResolvedValue(null),
	loadPaperMetadata: vi.fn().mockResolvedValue(null),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
	stat: vi.fn(async (path: string) => {
		const entry = disk.get(path);
		if (!entry) throw new Error(`No such file or directory: ${path}`);
		return {
			isFile: entry.kind === "file",
			isDirectory: entry.kind === "dir",
		};
	}),
	readDir: vi.fn(async (path: string) => {
		const entry = disk.get(path);
		if (entry?.kind !== "dir") {
			throw new Error(`Not a directory: ${path}`);
		}
		return entry.children;
	}),
	readFile: vi.fn(async (path: string) => {
		readFileCalls.push(path);
		const entry = disk.get(path);
		if (!entry) throw new Error(`No such file or directory: ${path}`);
		if (entry.kind === "dir") {
			throw new Error(`failed to read file: 是一个目录 (os error 21): ${path}`);
		}
		return entry.bytes;
	}),
	readTextFile: vi.fn(async (path: string) => {
		const entry = disk.get(path);
		if (!entry) throw new Error(`No such file or directory: ${path}`);
		if (entry.kind === "dir") {
			throw new Error(
				`failed to read file as text: 是一个目录 (os error 21): ${path}`,
			);
		}
		return new TextDecoder().decode(entry.bytes);
	}),
	exists: vi.fn(async (path: string) => disk.has(path)),
}));

describe("cold tab restore and canonical PDF discovery on paper directories", () => {
	const vault = "/vault";

	beforeEach(() => {
		disk.clear();
		readFileCalls.length = 0;
		setVaultPath(vault);
	});

	it("restores a dotted arXiv paper folder with only metadata.json without reading any directory", async () => {
		const paperDir = `${vault}/papers/Loc-Mapping/Odometry/1812.03506`;
		const pdfPath = `${paperDir}/1812.03506.pdf`;
		disk.set(paperDir, {
			kind: "dir",
			children: [
				{ name: "metadata.json", isFile: true, isDirectory: false },
				{ name: "1812.03506.pdf", isFile: true, isDirectory: false },
				{ name: "source", isFile: false, isDirectory: true },
			],
		});
		disk.set(`${paperDir}/metadata.json`, {
			kind: "file",
			bytes: new TextEncoder().encode("{}"),
		});
		disk.set(pdfPath, {
			kind: "file",
			bytes: new TextEncoder().encode("%PDF-1.4"),
		});

		const res = await loadTabResources(paperDir, vault, [], []);
		expect(res.kind).toBe("paper");
		expect(res.mode).toBe("pdf");
		expect(res.pdfBytes?.byteLength).toBe(8);
		expect(readFileCalls).toEqual([pdfPath]);

		// Also works when another paper is already in paperFolders, before tree refreshes.
		readFileCalls.length = 0;
		const resWithOtherFolders = await loadTabResources(
			paperDir,
			vault,
			[],
			[`${vault}/papers/other-paper`],
		);
		expect(resWithOtherFolders.kind).toBe("paper");
		expect(resWithOtherFolders.mode).toBe("pdf");
		expect(readFileCalls).toEqual([pdfPath]);
	});

	it("treats a non-paper folder ending in .pdf as a library scope without reading it as a PDF", async () => {
		const weirdDir = `${vault}/papers/Loc-Mapping/weird.pdf`;
		disk.set(weirdDir, {
			kind: "dir",
			children: [],
		});

		const res = await loadTabResources(weirdDir, vault, [], []);
		expect(res.kind).toBe("library");
		expect(readFileCalls).toEqual([]);
	});

	it("skips a directory named like the canonical PDF and resolves the actual root PDF file", async () => {
		const paperDir = `${vault}/papers/demo`;
		disk.set(paperDir, {
			kind: "dir",
			children: [
				{ name: "demo.pdf", isFile: false, isDirectory: true },
				{ name: "actual.pdf", isFile: true, isDirectory: false },
			],
		});
		disk.set(`${paperDir}/demo.pdf`, { kind: "dir", children: [] });
		disk.set(`${paperDir}/actual.pdf`, {
			kind: "file",
			bytes: new TextEncoder().encode("%PDF-1.4"),
		});

		expect(await findCanonicalPaperPdfPath(paperDir)).toBe(
			`${paperDir}/actual.pdf`,
		);
	});
});
