/**
 * arXiv daily recommendation — Host IPC.
 *
 * Ranks today's arXiv papers against the Vault library (embedding similarity
 * weighted toward recently added papers). The Host reuses its stored same-day
 * run unless `force` is set, so calling this on vault open is cheap.
 */

import {
	commands,
	type ListEmbeddingModelsResult,
	type ProbeEmbeddingResult,
	type RecommendItem,
	type RecommendResult,
} from "@/generated/bindings";
import { errorText } from "@/lib/core/error";
import { isSecretMask } from "@/lib/core/secret-mask";
import { callCommand } from "@/lib/platform/ipc";

/** Read models come straight from the generated wire contract. */
export type {
	ListEmbeddingModelsResult,
	ProbeEmbeddingResult,
	RecommendItem,
	RecommendResult,
};

/** Host marker for "no embedding endpoint configured" (Settings → Agent). */
export const ERR_NO_EMBEDDING = "recommend.no_embedding";
/** Host marker for "library has no abstracts to compare against". */
export const ERR_EMPTY_CORPUS = "recommend.empty_corpus";
/** Host marker for "the arXiv feeds returned nothing usable". */
export const ERR_NO_CANDIDATES = "recommend.no_candidates";
/** Host marker for "the embedding endpoint did not respond to the probe". */
export const ERR_PROBE_FAILED = "recommend.probe_failed";

export function isNoEmbeddingError(error: unknown): boolean {
	return errorMessage(error) === ERR_NO_EMBEDDING;
}

export function isEmptyCorpusError(error: unknown): boolean {
	return errorMessage(error) === ERR_EMPTY_CORPUS;
}

export function isNoCandidatesError(error: unknown): boolean {
	return errorMessage(error) === ERR_NO_CANDIDATES;
}

export function isProbeFailedError(error: unknown): boolean {
	const msg = errorMessage(error);
	return msg === ERR_PROBE_FAILED || msg.startsWith(`${ERR_PROBE_FAILED}:`);
}

const MAX_PROBE_DETAIL_CHARS = 320;

/**
 * Extract a concise, sanitized failure reason from a `probeEmbedding` error
 * for settings tooltips, stripping internal markers and redacting secrets.
 */
export function probeErrorDetail(
	error: unknown,
	secrets: readonly (string | undefined)[] = [],
): string | null {
	let detail = errorMessage(error);
	if (!detail || detail === ERR_PROBE_FAILED || detail === ERR_NO_EMBEDDING) {
		return null;
	}
	if (detail.startsWith(`${ERR_PROBE_FAILED}:`)) {
		detail = detail.slice(ERR_PROBE_FAILED.length + 1).trim();
	}
	if (!detail) return null;

	for (const rawSecret of secrets) {
		const secret = rawSecret?.trim();
		if (!secret || isSecretMask(secret)) continue;
		detail = detail.split(secret).join("***");
	}
	detail = detail.replace(/\bBearer\s+\S+/gi, "Bearer ***");
	detail = detail.replace(/\s+/g, " ").trim();
	if (!detail) return null;
	if (detail.length > MAX_PROBE_DETAIL_CHARS) {
		return `${detail.slice(0, MAX_PROBE_DETAIL_CHARS - 1).trimEnd()}…`;
	}
	return detail;
}

/**
 * Liveness check for the configured embedding endpoint.
 *
 * Pass any subset of `baseUrl` / `apiKey` / `model` to override the stored
 * values (the Agent settings pane tests its draft before committing). The
 * Host treats an empty string or the `*` mask as "use the stored value".
 */
export async function probeEmbedding(opts?: {
	baseUrl?: string;
	apiKey?: string;
	model?: string;
}): Promise<ProbeEmbeddingResult> {
	return callCommand(
		() =>
			commands.probeEmbedding({
				baseUrl: opts?.baseUrl ?? null,
				apiKey: opts?.apiKey ?? null,
				model: opts?.model ?? null,
			}),
		{ fallback: "recommend.probe_failed" },
	);
}

/**
 * Fetch available model ids from an OpenAI-compatible embedding endpoint's
 * `/models` route (the Host auto-handles optional `/v1` and `/embeddings`).
 */
export async function listEmbeddingModels(opts?: {
	baseUrl?: string;
	apiKey?: string;
}): Promise<ListEmbeddingModelsResult> {
	return callCommand(
		() =>
			commands.listEmbeddingModels({
				baseUrl: opts?.baseUrl ?? null,
				apiKey: opts?.apiKey ?? null,
			}),
		{ fallback: "recommend.probe_failed" },
	);
}

function errorMessage(error: unknown): string {
	return errorText(error).trim();
}

export async function recommendArxiv(opts: {
	vaultPath: string;
	categories?: string[];
	topN?: number;
	force?: boolean;
}): Promise<RecommendResult> {
	return callCommand(
		() =>
			commands.recommendArxiv({
				vaultPath: opts.vaultPath,
				categories: opts.categories ?? null,
				topN: opts.topN ?? null,
				force: opts.force ?? false,
			}),
		{ fallback: "recommend.failed" },
	);
}

/** Stored run, or null when this vault has never computed one. */
export async function recommendArxivLast(
	vaultPath: string,
): Promise<RecommendResult | null> {
	const result = await callCommand(
		() => commands.recommendArxivLast({ vaultPath }),
		{ fallback: "recommend.failed" },
	);
	return result ?? null;
}
