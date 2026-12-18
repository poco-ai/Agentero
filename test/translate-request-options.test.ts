import { beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/generated/bindings";
import { invokeTranslateText } from "@/lib/translate/api";
import { displayTranslateError } from "@/lib/translate/errors";
import { probeCommercialMtProvider } from "@/lib/translate/probe";
import { extraRequestBodyIssue } from "@/lib/translate/request-options";
import { makeCommercialMtService } from "@/lib/translate/services/commercial";

vi.mock("@/lib/platform/tauri", () => ({ isTauri: () => true }));
vi.mock("@/generated/bindings", () => ({
	commands: {
		translateText: vi.fn(async () => ({
			status: "ok",
			data: { text: "你好", provider: "openaicompatible" },
		})),
	},
}));

describe("translation request options", () => {
	beforeEach(() => vi.clearAllMocks());
	it.each([
		[
			"translate.extra_parameters_invalid",
			"Extra parameters must be a valid JSON object.",
		],
		[
			"translate.extra_parameters_reserved",
			"Extra parameters cannot override model, messages or stream.",
		],
	])("localizes %s at the display boundary", async (code, message) => {
		vi.mocked(commands.translateText).mockResolvedValueOnce({
			status: "error",
			error: { code, message: "Host fallback", details: null },
		});
		const result = invokeTranslateText({
			text: "Hi",
			sourceLang: "en",
			targetLang: "zh-CN",
			provider: "openaicompatible",
		});
		await expect(result).rejects.toThrow(code);
		expect(displayTranslateError(code)).toBe(message);
	});
	it("rejects non-objects and protected fields before saving", () => {
		for (const raw of ["{", "[]", "null", "42", '"text"'])
			expect(extraRequestBodyIssue(raw)).toBe("invalid");
		for (const key of ["model", "messages", "stream"])
			expect(extraRequestBodyIssue(JSON.stringify({ [key]: null }))).toBe(
				"reserved",
			);
		expect(
			extraRequestBodyIssue(
				'{"thinking":{"type":"disabled"},"stop":["END"],"vendor":null}',
			),
		).toBeNull();
		expect(extraRequestBodyIssue(" ")).toBeNull();
	});
	it("uses identical extra options for probes and actual translation", async () => {
		const config = {
			apiKey: "test-key",
			baseUrl: "http://localhost:9999/v1",
			model: "qwen3",
			extraRequestBody: '{"chat_template_kwargs":{"enable_thinking":false}}',
		};
		expect(
			await probeCommercialMtProvider("openaiCompatible", { config }),
		).toBe(true);
		await makeCommercialMtService("openaiCompatible").translate(
			{ text: "Hello", sourceLang: "auto", targetLang: "zh-CN" },
			{ providerConfig: config },
		);
		expect(commands.translateText).toHaveBeenCalledTimes(2);
		for (const [args] of vi.mocked(commands.translateText).mock.calls) {
			expect(args.extraRequestBody).toBe(config.extraRequestBody);
		}
	});
});
