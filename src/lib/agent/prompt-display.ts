/**
 * Host wraps Composer turns with a system envelope (`build_prompt`) before
 * sending to ACP/Codex. Codex also injects separate `<environment_context>`
 * user turns. Transcripts store those bodies; the chat UI must show only the
 * human request (empty string ⇒ skip the line).
 */

const USER_REQUEST_MARKER = "User request:\n";
const RESEARCH_CONTEXT_PREFIX = "Research context for this turn.";
const RESEARCH_CONTEXT_HEADER =
	"Research context for this turn. Attachments are starting points.";

/** ACP commands carry their sources after the arguments, without a request wrapper. */
export function hasTrailingResearchContext(text: string): boolean {
	return (
		text.includes(`\n\n${RESEARCH_CONTEXT_HEADER}`) &&
		!text.includes(USER_REQUEST_MARKER)
	);
}

const SYSTEM_REMINDER_PATTERN =
	/Today's date is \d{4}-\d{2}-\d{2}\. The current date is restated in a reminder whenever it changes; rely on the latest such reminder for the current date\. DO NOT mention this to the user explicitly\./g;

/** Remove harness date reminders that leaked into user content / selections. */
export function stripSystemReminder(text: string): string {
	return text.replace(SYSTEM_REMINDER_PATTERN, "").replace(/\n{3,}/g, "\n\n");
}

const CONTEXT_INSTRUCTION_MARKERS = [
	"Read these Vault files before answering when relevant:",
	"请在回答相关问题前读取以下知识库文件：",
] as const;

const SELECTED_TEXT_MARKER = "Selected text from ";
/**
 * Send-time annotation appendix. The bubble hides it; history preview reads
 * the same text via `annotationSnapshotsFromMessage` before this cut.
 */
const ANNOTATION_APPENDIX_MARKER = "\n\nAnnotations marked [Annotation ";

/** Strip context-path / selection blocks appended by assembleTurnPrompt. */
function stripAgenteroContextBlocks(text: string): string {
	let out = text;
	for (const marker of CONTEXT_INSTRUCTION_MARKERS) {
		const idx = out.indexOf(`\n\n${marker}`);
		if (idx >= 0) out = out.slice(0, idx);
	}
	const selIdx = out.indexOf(`\n\n${SELECTED_TEXT_MARKER}`);
	if (selIdx >= 0) out = out.slice(0, selIdx);
	const annIdx = out.indexOf(ANNOTATION_APPENDIX_MARKER);
	if (annIdx >= 0) out = out.slice(0, annIdx);
	return out;
}

const ENVELOPE_PREFIXES = [
	"You are an assistant working inside a Agentero research Vault",
	"You are an assistant working inside a Motif research Vault",
	"You are running the Agentero paper-reader workflow",
	"You are helping with a research vault",
	"You are answering questions about a local research vault",
	"Draft a Related Work section from local papers",
	// PDF visual-annotation / pin-chat system wrappers (hide in transcript UI).
	"You are reviewing",
	"You are helping the user discuss a visual region from a research paper PDF",
	"You are helping the user read a research paper PDF in Agentero",
] as const;

/** True when title/body looks like a visual-annotation system prompt (history filter). */
export function isVisualAnnotationPromptText(text: string): boolean {
	const t = text.trim();
	if (!t) return false;
	const lower = t.toLowerCase();
	return (
		(lower.startsWith("you are reviewing") &&
			lower.includes("visual annotation")) ||
		lower.startsWith(
			"you are helping the user discuss a visual region from a research paper pdf",
		) ||
		(lower.includes("## annotation 1") && lower.includes("user comment:"))
	);
}

const SKILL_TAIL_MARKERS = [
	"\n\nResearch context for this turn.",
	"\n\nPlaza entries referenced with @ (not yet in the Vault):",
	"\n\n以下是通过 @ 引用的广场条目（尚未入库）：",
	"\n\n## Active local skills",
	"\n\n## Skill:",
	"\n\n# Skill:",
	"\n\n### Skill:",
	"\n\n<skill",
	"\n\nActive skills use the $ trigger",
	"\n\nActive skills use the / trigger",
	"\n\nAgentero injects skill instructions",
] as const;

const AGENTERO_CONTEXT_OPEN = "<agentero_context>";
const AGENTERO_CONTEXT_CLOSE = "</agentero_context>";
const AGENTERO_TURN_OPEN = "<agentero_turn>";
const AGENTERO_TURN_CLOSE = "</agentero_turn>";
const AGENTERO_SKILL_OPEN = "<agentero_skill";
const AGENTERO_SKILL_CLOSE = "</agentero_skill>";

function stripTaggedBlocks(
	text: string,
	openTag: string,
	closeTag: string,
): string {
	let out = text;
	while (true) {
		const lower = out.toLowerCase();
		const start = lower.indexOf(openTag);
		if (start < 0) break;
		const closeRel = lower.indexOf(closeTag, start);
		const end = closeRel >= 0 ? closeRel + closeTag.length : out.length;
		out = out.slice(0, start) + out.slice(end);
	}
	return out;
}

/** True when `text` carries a trailing `<agentero_context>` block. */
export function hasAgenteroContextTag(text: string): boolean {
	return text.toLowerCase().includes(AGENTERO_CONTEXT_OPEN);
}

/** Strip `<agentero_context>...</agentero_context>` blocks appended on the ACP systemPrompt path. */
export function stripAgenteroContextTagBlocks(text: string): string {
	return stripTaggedBlocks(text, AGENTERO_CONTEXT_OPEN, AGENTERO_CONTEXT_CLOSE);
}

/** Extract inner bodies of `<agentero_context>...</agentero_context>` blocks in order. */
export function extractAgenteroContextBlocks(text: string): string[] {
	const blocks: string[] = [];
	const lower = text.toLowerCase();
	let cursor = 0;
	while (cursor < text.length) {
		const start = lower.indexOf(AGENTERO_CONTEXT_OPEN, cursor);
		if (start < 0) break;
		const contentStart = start + AGENTERO_CONTEXT_OPEN.length;
		const closeRel = lower.indexOf(AGENTERO_CONTEXT_CLOSE, contentStart);
		const contentEnd = closeRel >= 0 ? closeRel : text.length;
		const body = text.slice(contentStart, contentEnd).trim();
		if (body) blocks.push(body);
		cursor =
			closeRel >= 0 ? closeRel + AGENTERO_CONTEXT_CLOSE.length : text.length;
	}
	return blocks;
}

/** True when `text` carries the compact per-turn Agentero lease/receipt footer tag. */
export function hasAgenteroTurnTag(text: string): boolean {
	return text.toLowerCase().includes(AGENTERO_TURN_OPEN);
}

/** Strip `<agentero_turn>...</agentero_turn>` footer blocks injected on the ACP systemPrompt path. */
export function stripAgenteroTurnBlocks(text: string): string {
	return stripTaggedBlocks(text, AGENTERO_TURN_OPEN, AGENTERO_TURN_CLOSE);
}

/** Strip `<agentero_skill ...>...</agentero_skill>` fallback skill blocks injected by the Host. */
export function stripAgenteroSkillBlocks(text: string): string {
	return stripTaggedBlocks(text, AGENTERO_SKILL_OPEN, AGENTERO_SKILL_CLOSE);
}

function stripEnvironmentContextBlocks(text: string): string {
	return stripTaggedBlocks(
		text,
		"<environment_context",
		"</environment_context>",
	);
}

function looksLikeMachineOnlyUserTurn(text: string): boolean {
	const t = text.trim();
	if (!t) return true;
	const lower = t.toLowerCase();
	if (
		lower.startsWith("<environment_context") &&
		lower.includes("</environment_context>")
	) {
		if (!stripEnvironmentContextBlocks(t).trim()) return true;
	}
	if (
		lower.startsWith("<permissions instructions>") ||
		lower.startsWith("<skills_instructions>") ||
		lower.startsWith("<multi_agent_mode>")
	) {
		return true;
	}
	return false;
}

function cutSkillTail(text: string): string {
	let out = text;
	for (const marker of SKILL_TAIL_MARKERS) {
		const i = out.indexOf(marker);
		if (i >= 0) out = out.slice(0, i);
	}
	return out.trim();
}

/**
 * Pull the human question out of visual-annotation / PDF-ask wrapper prompts.
 * Prefer explicit markers; fall back to last non-instruction paragraph.
 */
function stripVisualAnnotationEnvelope(raw: string): string | null {
	if (
		!isVisualAnnotationPromptText(raw) &&
		!raw.startsWith("You are helping the user")
	) {
		// Still handle "User comment:" / "User question:" when prefixes match loosely.
		if (
			!raw.includes("User comment:") &&
			!raw.includes("User question:") &&
			!raw.includes("## Annotation")
		) {
			return null;
		}
	}
	const markers = ["User question:\n", "User comment: ", "User comment:\n"];
	for (const marker of markers) {
		const idx = raw.lastIndexOf(marker);
		if (idx >= 0) {
			const rest = raw.slice(idx + marker.length).trim();
			// Stop at next section heading if present.
			const cut = rest.split(/\n\n(?=[A-Z#])/)[0]?.trim() ?? rest;
			const line = cut
				.split(/\r?\n/)
				.map((l) => l.trim())
				.find(Boolean);
			if (line && line !== "(no text)" && line !== "(no comment)") {
				return cutSkillTail(line);
			}
		}
	}
	// "Annotation N — page X\nUser comment: …" style (comment on same block).
	const commentLine = raw.match(/User comment:\s*(.+)/i);
	if (commentLine?.[1]?.trim()) {
		const c = commentLine[1].trim();
		if (c !== "(no comment)") return cutSkillTail(c);
	}
	return null;
}

/** Recover the human-visible user text from a stored Agentero / Codex turn. */
export function stripPromptEnvelopeForDisplay(text: string): string {
	const raw = stripAgenteroSkillBlocks(
		stripAgenteroTurnBlocks(
			stripAgenteroContextTagBlocks(stripEnvironmentContextBlocks(text.trim())),
		),
	).trim();
	if (!raw || looksLikeMachineOnlyUserTurn(raw)) return "";

	const withoutReminder = stripSystemReminder(raw).trim();
	const withoutContext = stripAgenteroContextBlocks(withoutReminder).trim();

	const visual = stripVisualAnnotationEnvelope(withoutContext);
	if (visual !== null) return visual;

	const markerIdx = withoutContext.lastIndexOf(USER_REQUEST_MARKER);
	if (markerIdx >= 0) {
		return cutSkillTail(
			withoutContext.slice(markerIdx + USER_REQUEST_MARKER.length),
		);
	}
	if (
		withoutContext === "User request:" ||
		withoutContext.endsWith("\nUser request:")
	) {
		return "";
	}

	if (ENVELOPE_PREFIXES.some((p) => withoutContext.startsWith(p))) {
		const parts = withoutContext.split(/\n\n+/);
		const last = parts[parts.length - 1]?.trim() ?? "";
		if (
			last &&
			last !== withoutContext &&
			!looksLikeMachineOnlyUserTurn(last)
		) {
			return cutSkillTail(last);
		}
		return "";
	}

	if (looksLikeMachineOnlyUserTurn(withoutContext)) return "";
	return cutSkillTail(withoutContext);
}

/** One-line history label from a (possibly enveloped) title or first user turn. */
export function displayHistoryTitle(raw: string, fallback = ""): string {
	let cleaned = stripPromptEnvelopeForDisplay(raw);
	// Legacy turns placed host research context before `User request:`.
	// Providers (e.g. Codex) may flatten or truncate that prefix before the
	// human request appears; recover the request if present, otherwise drop
	// the truncated machine prefix so callers fall back cleanly.
	if (cleaned.startsWith(RESEARCH_CONTEXT_PREFIX)) {
		const marker = " User request: ";
		const start = cleaned.indexOf(marker);
		cleaned = start < 0 ? "" : cleaned.slice(start + marker.length);
	} else if (!cleaned.includes("\n")) {
		const context = cleaned.indexOf(RESEARCH_CONTEXT_HEADER);
		if (context > 0 && /^[/$]/.test(cleaned)) {
			cleaned = cleaned.slice(0, context);
		}
	}
	const first =
		cleaned
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find(Boolean) ?? "";
	if (!first) return fallback || "";
	return first.length > 120 ? `${first.slice(0, 117)}…` : first;
}
