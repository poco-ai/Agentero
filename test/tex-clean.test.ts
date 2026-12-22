import { beforeEach, describe, expect, it, vi } from "vitest";

const cleanLatexAuxFilesMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/platform/tauri", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/platform/tauri")>()),
	isTauri: () => true,
}));

vi.mock("@/generated/bindings", () => ({
	commands: {
		cleanLatexAuxFiles: cleanLatexAuxFilesMock,
		detectLatexEngines: vi.fn(),
	},
}));

vi.mock("@/lib/platform/notify", () => ({
	notifyError: vi.fn(),
	notifySuccess: vi.fn(),
	notifyUndo: vi.fn(),
	notifyWarning: vi.fn(),
}));

import { notifyError, notifySuccess } from "@/lib/platform/notify";
// Import after the mocks: cleanTexAuxFiles saves through mocked barrels.
import { cleanTexAuxFiles, texCompileStore } from "@/lib/tex/compile-store";

const TEX_PATH = "/Users/philfan/l/paper/thesis/main.tex";

beforeEach(() => {
	vi.mocked(notifyError).mockClear();
	vi.mocked(notifySuccess).mockClear();
	cleanLatexAuxFilesMock.mockReset();
	texCompileStore.setState({
		engines: [],
		enginesLoading: false,
		selectedEngine: null,
		compilingPath: null,
	});
});

describe("cleanTexAuxFiles", () => {
	it("runs latexmk -c for the path and toasts success", async () => {
		cleanLatexAuxFilesMock.mockResolvedValue({ status: "ok", data: null });

		const ok = await cleanTexAuxFiles(TEX_PATH);

		expect(ok).toBe(true);
		expect(cleanLatexAuxFilesMock).toHaveBeenCalledWith(TEX_PATH);
		expect(notifySuccess).toHaveBeenCalledTimes(1);
		expect(notifyError).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "surfaces the backend message when the clean fails",
			setup: () =>
				cleanLatexAuxFilesMock.mockResolvedValue({
					status: "error",
					error: {
						code: "message",
						message: "latexmk not found on this system",
						details: null,
					},
				}),
			message: "latexmk not found on this system",
		},
		{
			name: "notifies a fallback when the failure carries no message",
			setup: () =>
				cleanLatexAuxFilesMock.mockResolvedValue({
					status: "error",
					error: { code: "message", message: "", details: null },
				}),
			message: undefined,
		},
		{
			name: "notifies the thrown error when the invoke rejects",
			setup: () =>
				cleanLatexAuxFilesMock.mockRejectedValue(new Error("ipc gone")),
			message: "ipc gone",
		},
	])("$name", async ({ setup, message }) => {
		setup();

		const ok = await cleanTexAuxFiles(TEX_PATH);

		expect(ok).toBe(false);
		expect(notifyError).toHaveBeenCalledTimes(1);
		if (message !== undefined) {
			expect(notifyError).toHaveBeenCalledWith(message);
		}
		expect(notifySuccess).not.toHaveBeenCalled();
	});

	it("is a no-op while a compile is in flight", async () => {
		texCompileStore.setState({ compilingPath: TEX_PATH });

		const ok = await cleanTexAuxFiles(TEX_PATH);

		expect(ok).toBe(false);
		expect(cleanLatexAuxFilesMock).not.toHaveBeenCalled();
		expect(notifySuccess).not.toHaveBeenCalled();
	});
});
