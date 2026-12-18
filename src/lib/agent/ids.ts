/**
 * Monotonic id generators for Agent chat lines and parts.
 */

let chatLineSeq = 0;
export function nextLineId(prefix: string): string {
	chatLineSeq += 1;
	return `${prefix}-${chatLineSeq}`;
}

let agentPartSeq = 0;
export function nextPartId(prefix: string): string {
	agentPartSeq += 1;
	return `${prefix}-${agentPartSeq}`;
}

/** Test helper — reset module counters between cases. */
export function resetAgentChatIds(): void {
	chatLineSeq = 0;
	agentPartSeq = 0;
}
