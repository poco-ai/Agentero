import {
	exists,
	mkdir,
	readDir,
	readFile,
	readTextFile,
	stat,
	writeFile,
	writeTextFile,
} from "@tauri-apps/plugin-fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	isNotVaultFileError,
	isPathMissingError,
	NotVaultFileError,
	readVaultBytes,
	readVaultFile,
	vaultFileExists,
	vaultPathExists,
	vaultPathKind,
	writeVaultBytes,
	writeVaultFile,
} from "@/lib/vault/fs";
import {
	remoteCacheFile,
	remoteList,
	remoteReadText,
} from "@/lib/vault/remote/remote-vault";

vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => true }));
vi.mock("@tauri-apps/plugin-fs", () => ({
	stat: vi.fn(),
	readDir: vi.fn().mockResolvedValue([]),
	readTextFile: vi.fn().mockResolvedValue("# notes"),
	readFile: vi.fn().mockResolvedValue(new Uint8Array()),
	writeTextFile: vi.fn().mockResolvedValue(undefined),
	writeFile: vi.fn().mockResolvedValue(undefined),
	mkdir: vi.fn().mockResolvedValue(undefined),
	exists: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/vault/remote/remote-vault", async (original) => ({
	...(await original<typeof import("@/lib/vault/remote/remote-vault")>()),
	remoteList: vi.fn(),
	remoteReadText: vi.fn(),
	remoteCacheFile: vi.fn(),
}));

describe("Vault plugin-fs boundary", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(readTextFile).mockResolvedValue("# notes");
		vi.mocked(readFile).mockResolvedValue(new Uint8Array([1, 2]));
		vi.mocked(readDir).mockResolvedValue([]);
	});

	it.each([
		String.raw`\\?\D:\新建文件夹 (2)\papers\风电齿轮/NOTES.md`,
		"//?/D:/新建文件夹 (2)/papers/风电齿轮/NOTES.md",
	])(
		"normalizes old mixed notes paths for reading and autosaving without pre-flight stat: %s",
		async (path) => {
			const expected = String.raw`\\?\D:\新建文件夹 (2)\papers\风电齿轮\NOTES.md`;
			expect(await readVaultFile(path)).toBe("# notes");
			await writeVaultFile(path, "edited notes");
			expect(stat).not.toHaveBeenCalled();
			expect(readTextFile).toHaveBeenCalledWith(expected);
			expect(mkdir).toHaveBeenCalledWith(
				String.raw`\\?\D:\新建文件夹 (2)\papers\风电齿轮`,
				{ recursive: true },
			);
			expect(writeTextFile).toHaveBeenCalledWith(expected, "edited notes");
			const bytes = new Uint8Array([1, 2]);
			await readVaultBytes(path);
			await writeVaultBytes(path, bytes);
			await vaultPathExists(path);
			expect(stat).not.toHaveBeenCalled();
			expect(readFile).toHaveBeenCalledWith(expected);
			expect(writeFile).toHaveBeenCalledWith(expected, bytes);
			expect(exists).toHaveBeenCalledWith(expected);
		},
	);

	it("classifies POSIX EISDIR and Windows directory read errors as NotVaultFileError only on failure", async () => {
		vi.mocked(readFile).mockRejectedValueOnce(
			new Error("failed to read file: 是一个目录 (os error 21)"),
		);
		await expect(readVaultBytes("/vault/papers/1812.03506")).rejects.toThrow(
			NotVaultFileError,
		);
		expect(stat).not.toHaveBeenCalled();

		// Windows returns ERROR_ACCESS_DENIED (os error 5) when reading a directory.
		vi.mocked(readTextFile).mockRejectedValueOnce(
			new Error("Access is denied. (os error 5)"),
		);
		vi.mocked(stat).mockResolvedValueOnce({
			isFile: false,
			isDirectory: true,
		} as Awaited<ReturnType<typeof stat>>);
		await expect(readVaultFile("C:/vault/papers/1812.03506")).rejects.toThrow(
			NotVaultFileError,
		);
		expect(stat).toHaveBeenCalledOnce();

		// Missing files rethrow directly without extra stat calls.
		vi.mocked(stat).mockClear();
		vi.mocked(readFile).mockRejectedValueOnce(
			new Error("No such file or directory (os error 2)"),
		);
		let caught: unknown;
		try {
			await readVaultBytes("/vault/papers/missing.pdf");
		} catch (error) {
			caught = error;
		}
		expect(isPathMissingError(caught)).toBe(true);
		expect(isNotVaultFileError(caught)).toBe(false);
		expect(stat).not.toHaveBeenCalled();
	});

	it("reads remote files without listing parent dirs and surfaces host not_a_file errors", async () => {
		vi.mocked(remoteReadText).mockResolvedValueOnce("# remote");
		expect(await readVaultFile("remote:s1/papers/1812.03506/NOTES.md")).toBe(
			"# remote",
		);
		expect(remoteList).not.toHaveBeenCalled();

		const notFileErr = Object.assign(
			new Error("not a regular file: papers/1812.03506"),
			{ code: "not_a_file" },
		);
		vi.mocked(remoteCacheFile).mockRejectedValueOnce(notFileErr);
		await expect(readVaultBytes("remote:s1/papers/1812.03506")).rejects.toThrow(
			NotVaultFileError,
		);
		expect(remoteList).not.toHaveBeenCalled();

		await expect(readVaultBytes("remote:s1/")).rejects.toThrow(
			NotVaultFileError,
		);
	});

	it("classifies vaultPathKind and vaultFileExists for files, directories, and missing paths", async () => {
		vi.mocked(stat).mockResolvedValueOnce({
			isFile: true,
			isDirectory: false,
		} as Awaited<ReturnType<typeof stat>>);
		expect(await vaultPathKind("/vault/papers/a/a.pdf")).toBe("file");

		vi.mocked(stat).mockResolvedValueOnce({
			isFile: false,
			isDirectory: true,
		} as Awaited<ReturnType<typeof stat>>);
		expect(await vaultFileExists("/vault/papers/a/a.pdf")).toBe(false);

		vi.mocked(stat).mockRejectedValueOnce(new Error("ENOENT"));
		expect(await vaultPathKind("/vault/papers/missing")).toBeNull();
	});
});
