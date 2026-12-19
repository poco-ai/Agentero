import { Channel } from "@tauri-apps/api/core";
import { commands } from "@/generated/bindings";
import { hostedTranslation } from "@/lib/account/capabilities";
import { callCommandResult } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";

/** Host marker for "the built-in provider has no compiled-in key". */
export const ERR_TRANSLATE_NO_BUILTIN_KEY = "translate.no_builtin_key";
export const ERR_TRANSLATE_EXTRA_INVALID = "translate.extra_parameters_invalid";
export const ERR_TRANSLATE_TERMINOLOGY = "translate.terminology_not_preserved";
export const ERR_TRANSLATE_EXTRA_RESERVED =
	"translate.extra_parameters_reserved";
/** Streaming silence budget, or a one-shot total deadline, elapsed. */
export const ERR_TRANSLATE_TIMEOUT = "translate.timeout";
/** Model stopped on length or a content filter. The text is unfinished. */
export const ERR_TRANSLATE_INCOMPLETE = "translate.incomplete";
export const ERR_TRANSLATE_INDEX_PROMPT_ECHO = "translate.index_prompt_echo";

/**
 * Host MT command via the generated typed binding (tauri-specta pilot).
 * `provider` selects a free web engine or a commercial BYOK engine.
 * Regenerate bindings: `cargo test -p agentero export_typescript_bindings`.
 */
export async function invokeTranslateText(args: {
	text: string;
	sourceLang: string;
	targetLang: string;
	provider: string;
	apiKey?: string;
	baseUrl?: string;
	model?: string;
	dictionary?: boolean;
	dictionarySurrounding?: string;
	dictionaryReference?: string;
	extraRequestBody?: string;
	/**
	 * Host timeout (ms), clamped 1s–30s. One-shot providers use it as a total
	 * deadline. Streaming providers use it as the longest gap with no output.
	 */
	timeoutMs?: number;
	/** Receives each increment when the provider streams; others call it never. */
	onDelta?: (chunk: string) => void;
}): Promise<string> {
	if (args.provider === "agentero") {
		const text = await hostedTranslation(
			args.text,
			args.sourceLang,
			args.targetLang,
		);
		args.onDelta?.(text);
		return text;
	}
	if (!isTauri()) {
		throw new Error("Free translation requires the Tauri desktop app.");
	}
	const request = {
		text: args.text,
		sourceLang: args.sourceLang,
		targetLang: args.targetLang,
		provider: args.provider,
		apiKey: args.apiKey?.trim() || null,
		baseUrl: args.baseUrl?.trim() || null,
		model: args.model?.trim() || null,
		dictionary: args.dictionary ?? false,
		dictionarySurrounding: args.dictionarySurrounding || null,
		dictionaryReference: args.dictionaryReference || null,
		extraRequestBody: args.extraRequestBody?.trim() || null,
		timeoutMs: args.timeoutMs ?? null,
	};
	const onDelta = args.onDelta;
	let res: Awaited<ReturnType<typeof commands.translateText>>;
	if (onDelta) {
		const channel = new Channel<string>();
		channel.onmessage = onDelta;
		res = await callCommandResult(() =>
			commands.translateTextStream(request, channel),
		);
	} else {
		res = await callCommandResult(() => commands.translateText(request));
	}
	if (res.status === "error") {
		// Only a known domain marker is surfaced verbatim for `displayTranslateError`
		// to map. `AppError::code()` also yields generic codes (`io`, `json`,
		// `sqlite`), so treating "not `message`" as a marker would eventually show
		// users a bare code instead of the Host's human text.
		const code = res.error.code;
		throw new Error(
			code === ERR_TRANSLATE_NO_BUILTIN_KEY ||
				code === ERR_TRANSLATE_TERMINOLOGY ||
				code === ERR_TRANSLATE_EXTRA_INVALID ||
				code === ERR_TRANSLATE_EXTRA_RESERVED ||
				code === ERR_TRANSLATE_TIMEOUT ||
				code === ERR_TRANSLATE_INCOMPLETE ||
				code === ERR_TRANSLATE_INDEX_PROMPT_ECHO
				? code
				: res.error.message || "translate failed",
		);
	}
	return res.data.text;
}
