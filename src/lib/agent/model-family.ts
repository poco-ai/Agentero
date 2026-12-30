/**
 * Pure heuristic classifier mapping an ACP model entry (`{ id, name, group }`)
 * to its model family for brand-mark display. Zero React imports so it stays
 * usable in headless helpers and unit tests.
 */

export type ModelFamily =
	| "claude"
	| "openai"
	| "gemini"
	| "deepseek"
	| "qwen"
	| "kimi"
	| "glm"
	| "minimax"
	| "grok"
	| "llama"
	| "mistral"
	| "mimo"
	| "step"
	| "perplexity"
	| "unknown";

const PROVIDER_PREFIX_MAP: ReadonlyArray<readonly [RegExp, ModelFamily]> = [
	[/^anthropic\//, "claude"],
	[/^openai\//, "openai"],
	[/^google\//, "gemini"],
	[/^deepseek\//, "deepseek"],
	[/^(?:qwen|alibaba)\//, "qwen"],
	[/^(?:moonshot|moonshotai)\//, "kimi"],
	[/^(?:zhipu|zhipuai|z-ai|zai|bigmodel)\//, "glm"],
	[/^minimax\//, "minimax"],
	[/^(?:x-ai|xai)\//, "grok"],
	[/^(?:meta|meta-llama)\//, "llama"],
	[/^(?:mistral|mistralai)\//, "mistral"],
	[/^xiaomi\//, "mimo"],
	[/^stepfun\//, "step"],
	[/^perplexity\//, "perplexity"],
];

const KEYWORD_RULES: ReadonlyArray<readonly [RegExp, ModelFamily]> = [
	[/(?:^|[\s:/_.-])(?:claude|anthropic)(?:$|[\s:/_.-])/, "claude"],
	[/(?:^|[\s:/_.-])(?:opus|sonnet|haiku)(?:$|[\s:/_.-]|\d)/, "claude"],
	[/(?:^|[\s:/_.-])(?:gpt|chatgpt|codex)(?:$|[\s:/_.-]|\d)/, "openai"],
	[/(?:^|[\s:/_.-])o(?:1|3|4)(?:$|[\s:/_.-]|-mini|-pro|-preview)/, "openai"],
	[/(?:^|[\s:/_.-])(?:gemini|gemma)(?:$|[\s:/_.-]|\d)/, "gemini"],
	[/orchestrator\s*\((?:gemini|neon|carbon|helium|hydrogen)/, "gemini"],
	[/(?:^|[\s:/_.-])deepseek(?:$|[\s:/_.-]|\d)/, "deepseek"],
	[/(?:^|[\s:/_.-])(?:qwen|qwq)(?:$|[\s:/_.-]|\d)/, "qwen"],
	[/(?:^|[\s:/_.-])(?:kimi|moonshot)(?:$|[\s:/_.-]|\d)/, "kimi"],
	[/(?:^|[\s:/_.-])(?:glm|chatglm|zhipu|zcode)(?:$|[\s:/_.-]|\d)/, "glm"],
	[/(?:^|[\s:/_.-])(?:minimax|abab)(?:$|[\s:/_.-]|\d)/, "minimax"],
	[/(?:^|[\s:/_.-])grok(?:$|[\s:/_.-]|\d)/, "grok"],
	[/(?:^|[\s:/_.-])llama(?:$|[\s:/_.-]|\d)/, "llama"],
	[
		/(?:^|[\s:/_.-])(?:mistral|mixtral|codestral|devstral|pixtral)(?:$|[\s:/_.-]|\d)/,
		"mistral",
	],
	[/(?:^|[\s:/_.-])mimo(?:$|[\s:/_.-]|\d)/, "mimo"],
	[/(?:^|[\s:/_.-])stepfun(?:$|[\s:/_.-])/, "step"],
	[/(?:^|[\s:/_.-])step-(?:\d|r\d|flash|pro|mini|lite|vision)/, "step"],
	[/(?:^|[\s:/_.-])(?:perplexity|sonar)(?:$|[\s:/_.-]|\d)/, "perplexity"],
];

function matchProviderPrefix(rawId: string): ModelFamily | null {
	const id = rawId.trim().toLowerCase();
	if (!id) return null;
	for (const [pattern, family] of PROVIDER_PREFIX_MAP) {
		if (pattern.test(id)) return family;
	}
	return null;
}

function matchKeywords(text: string): ModelFamily | null {
	const normalized = text.trim().toLowerCase();
	if (!normalized) return null;
	for (const [pattern, family] of KEYWORD_RULES) {
		if (pattern.test(normalized)) return family;
	}
	return null;
}

export function detectModelFamily(model: {
	id: string;
	name?: string | null;
	group?: string | null;
}): ModelFamily {
	return (
		matchProviderPrefix(model.id) ??
		matchKeywords(model.id) ??
		(model.name ? matchKeywords(model.name) : null) ??
		(model.group ? matchKeywords(model.group) : null) ??
		"unknown"
	);
}
