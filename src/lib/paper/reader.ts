/**
 * paper-reader workflow: run the paper-reader skill against a paper folder,
 * surface progress via background tasks, mark catalog `is_read` on success.
 *
 * Skill activation syntax is provider-specific and owned entirely by the Host
 * (`skill_mention_style` + `paper_reader_skill_line`), which knows the resolved
 * agent template. This module must not restate it, or the two halves of the same
 * prompt can disagree about whether `$` / `/` activates anything.
 */

import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import {
	type AgentPlanEntry,
	listAgents,
	runOnce,
	waitForAgentTerminal,
} from "@/lib/agent";
import { errorText } from "@/lib/core/error";
import {
	enqueueTaskSettled,
	registerTaskHandler,
	reportTaskPhase,
	type TaskExecutorContext,
	type TaskHandlerOutcome,
	TaskResultError,
} from "@/lib/jobs/tasks";
import { setLibraryPaperIsRead } from "@/lib/paper/library-store";
import { setPaperReading } from "@/lib/paper/resources";
import { fireCommand } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";
import { loadSettings } from "@/lib/settings";
import { resolveTranslateAgent } from "@/lib/translate";
import { joinVaultPath } from "@/lib/vault";
import { readVaultFile } from "@/lib/vault/fs";

const PAPER_READER_SKILL_ID = "paper-reader";

/** Reason a finished paper-reader run still failed its notes (#958). */
export type PaperReaderNotesProblem = "missing" | "unchanged" | "garbled";

/**
 * Gate the "mark read" step on what the run actually produced.
 *
 * Agents can end their session "completed" after writing garbage (Windows
 * code-page writes turn CJK into `?`) or after writing nothing at all (the
 * NOTES.md is still the import shell). Treating either as success hid the read
 * button with no way back (#958), so the workflow refuses to mark and stays
 * retryable instead.
 */
export function paperReaderNotesProblem(input: {
	before: string | null;
	after: string | null;
	/** Chinese body was requested (locale-driven, same rule as the prompt). */
	expectChinese: boolean;
}): PaperReaderNotesProblem | null {
	const { before, after, expectChinese } = input;
	if (after == null || !after.trim()) return "missing";
	if (after === before) return "unchanged";
	if (after.includes("�")) return "garbled";
	if (expectChinese) {
		const cjk = (after.match(/[一-鿿]/g) ?? []).length;
		// Chinese prose lost to '?' substitution keeps section structure but
		// leaves zero CJK behind and long '?' clusters where sentences were.
		const questionRuns = (after.match(/\?{3,}/g) ?? []).length;
		if (cjk === 0 && questionRuns >= 3) return "garbled";
	}
	return null;
}

/**
 * Language line for paper-reader NOTES.md body, based on the resolved App
 * locale (`i18n.language` after settings load: `en` | `zh-CN`).
 * Section headings and note structure come from the vault's paper-reader skill.
 */
export function paperReaderLanguageInstruction(
	language: string = i18n.language,
): string {
	const lang = (language || "en").toLowerCase();
	if (lang.startsWith("zh")) {
		return "Write the NOTES.md body in Chinese (Simplified).";
	}
	return "Write the NOTES.md body in English.";
}

/**
 * User-facing request body: request facts only.
 *
 * Activation is Host-side — `build_prompt` states the syntax and
 * `skill_activation_prefix` prepends the native `$` / `/` trigger.
 */
export function buildPaperReaderUserPrompt(
	paperRel: string,
	language: string = i18n.language,
): string {
	return [
		`Paper folder (Vault-relative): \`${paperRel}\`.`,
		"Prefer TeX under source/, else PAPER.md, else local PDF. If appendix or supplement PDFs exist under attachments/, check them before reporting missing details and cite them with #page=N.",
		`Write structured lecture notes into \`${paperRel}/NOTES.md\`.`,
		"Do not change the paper's catalog read mark. Agentero updates it only after verifying the notes.",
		"Embed figures with Markdown image syntax whose src is relative to the paper folder (e.g. `source/figures/fig1.png`); never vault-prefix image srcs.",
		paperReaderLanguageInstruction(language),
		"Keep valid [[wikilinks]]. Use inline PDF fragment links or notes wikilinks for citations; do not add a trailing ## Sources block.",
	].join("\n");
}

/**
 * Agent seat for the background paper-reader run: the `paperReader` settings
 * seat (empty = default Agent + the model last picked for it).
 *
 * ACP sessions otherwise start on whatever model the Agent CLI defaults to
 * (for OpenCode that is a free Zen model), so the workflow has to pin the model
 * explicitly — same fallback the chat composer and the other seats resolve.
 */
async function resolvePaperReaderSeat(): Promise<{
	agentId?: string;
	modelId?: string;
}> {
	const registry = await listAgents().catch(() => null);
	return resolveTranslateAgent(loadSettings().paperReader, registry);
}

function planDetail(entries: AgentPlanEntry[]): string {
	if (!entries.length) {
		return i18n.t("app:tasks.paperReadRunning");
	}
	const active = entries.find(
		(e) => e.status === "in_progress" || e.status === "pending",
	);
	return (
		active?.content?.trim() ||
		entries[entries.length - 1]?.content?.trim() ||
		i18n.t("app:tasks.paperReadRunning")
	);
}

/** Register the renderer-side `paperRead` executor before `startTaskRuntime`. */
export function registerPaperReadTaskExecutor(): void {
	registerTaskHandler("paperRead", runPaperReadExecutor);
}

async function runPaperReadExecutor(
	ctx: TaskExecutorContext,
): Promise<TaskHandlerOutcome> {
	const paperRel = (ctx.paperPath ?? "")
		.replace(/\\/g, "/")
		.replace(/^\/+|\/+$/g, "");
	if (!paperRel) {
		throw new Error(i18n.t("sidebar:fileTree.readFailed"));
	}
	const { vaultPath, signal } = ctx;
	setPaperReading(vaultPath, paperRel, true);
	let activeSessionId: string | null = null;
	try {
		await reportTaskPhase(ctx, i18n.t("app:tasks.paperReadStarting"));

		const notesRel = `${paperRel}/NOTES.md`;
		const notesAbs = joinVaultPath(vaultPath, notesRel);
		// An unchanged NOTES.md means the agent did not write any notes.
		const notesBefore = await readVaultFile(notesAbs).catch(() => null);

		const userPrompt = buildPaperReaderUserPrompt(paperRel);
		const seat = await resolvePaperReaderSeat();

		const cancelAgent = () => {
			if (activeSessionId) {
				void fireCommand(
					() => commands.agentCancelRun(activeSessionId as string),
					"agentCancelRun",
				);
			}
		};
		signal.addEventListener("abort", cancelAgent, { once: true });
		try {
			await waitForAgentTerminal(
				() =>
					runOnce({
						agentId: seat.agentId,
						modelId: seat.modelId,
						vaultPath,
						workflow: "paper_reader",
						target: paperRel,
						prompt: userPrompt,
						skillIds: [PAPER_READER_SKILL_ID],
						permissionMode: "auto",
						// Background workflow — never surface in Agent chat history.
						hideFromChatHistory: true,
					}),
				{
					signal,
					abortedError: i18n.t("app:tasks.cancelled"),
					fallbackError: i18n.t("app:tasks.paperReadFailed"),
					onAccepted: (accepted) => {
						activeSessionId = accepted.sessionId;
						if (signal.aborted) {
							cancelAgent();
							return;
						}
						void reportTaskPhase(ctx, i18n.t("app:tasks.paperReadRunning"));
					},
					onPlan: (ev) => {
						void reportTaskPhase(ctx, planDetail(ev.entries ?? []));
					},
					onTool: (ev) => {
						const title = ev.title?.trim();
						if (title) {
							void reportTaskPhase(ctx, title);
						}
					},
				},
			);
		} finally {
			signal.removeEventListener("abort", cancelAgent);
		}

		// Completed ≠ useful: verify NOTES.md actually changed and is not
		// mojibake before flipping the catalog read state (#958).
		const notesAfter = await readVaultFile(notesAbs).catch(() => null);
		const expectChinese = (i18n.language || "en")
			.toLowerCase()
			.startsWith("zh");
		const problem = paperReaderNotesProblem({
			before: notesBefore,
			after: notesAfter,
			expectChinese,
		});
		if (problem) {
			// A failed run must not undo an explicit mark made while it ran.
			const message =
				problem === "garbled"
					? i18n.t("app:tasks.paperReadGarbled")
					: i18n.t("app:tasks.paperReadNoNotes");
			throw new TaskResultError(message, {
				notes: notesRel,
				session_id: activeSessionId,
				problem,
				is_read: false,
			});
		}

		await reportTaskPhase(ctx, i18n.t("app:tasks.paperReadMarking"));
		try {
			await setLibraryPaperIsRead(vaultPath, paperRel, true);
		} catch (error) {
			throw new TaskResultError(errorText(error), {
				notes: notesRel,
				session_id: activeSessionId,
				problem: "mark_read_failed",
				is_read: false,
			});
		}
		await reportTaskPhase(ctx, i18n.t("app:tasks.paperReadDone"));
		return {
			result: {
				notes: notesRel,
				session_id: activeSessionId,
				is_read: true,
			},
		};
	} finally {
		setPaperReading(vaultPath, paperRel, false);
	}
}

/**
 * Start paper-reader for a Vault-relative paper path via the shared
 * `paperRead` JobCenter queue. Duplicate active submissions dedupe on
 * `(vault, paper)`.
 */
export async function runPaperReaderWorkflow(opts: {
	vaultRoot: string;
	/** Vault-relative paper folder, e.g. papers/1706.03762 */
	paperPath: string;
}): Promise<void> {
	if (!isTauri()) {
		throw new Error(i18n.t("sidebar:fileTree.readDesktopOnly"));
	}
	const paperRel = opts.paperPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (!paperRel) {
		throw new Error(i18n.t("sidebar:fileTree.readFailed"));
	}
	await enqueueTaskSettled({
		kind: "paperRead",
		vaultPath: opts.vaultRoot,
		path: paperRel,
	});
}
