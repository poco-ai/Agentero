/**
 * Build a copy/paste Agent prompt for Doctor residual wikilink issues.
 * Language follows the app UI locale (zh-CN vs en).
 */

import type {
	WikiCheckIssue,
	WikilinkRepairResidual,
	WikilinkRepairSuggestion,
} from "@/lib/doctor/api";

function isChineseLocale(language?: string): boolean {
	const tag = (language ?? "").toLowerCase();
	return tag.startsWith("zh");
}

export function buildDoctorWikilinkAgentPrompt(input: {
	vaultPath: string;
	residuals: WikilinkRepairResidual[];
	/** Lightweight suggestions already offered in Doctor (for context). */
	suggestions?: WikilinkRepairSuggestion[];
	/** Full diagnosis issues when residuals alone are thin. */
	issues?: WikiCheckIssue[];
	/** BCP-47 / i18n language (e.g. zh-CN, en). Defaults to English. */
	language?: string;
}): string {
	const zh = isChineseLocale(input.language);

	const residualLines = input.residuals.map((item, index) => {
		const bits = [
			`${index + 1}. ${item.source}:${item.line}`,
			`status=${item.status}`,
			`editKind=${item.editKind}`,
			`current="${item.expected}"`,
			`targetRaw="${item.targetRaw}"`,
		];
		if (item.targetPath) bits.push(`resolvedPath=${item.targetPath}`);
		if (item.candidates?.length) {
			bits.push(`candidates=${item.candidates.join(" | ")}`);
		}
		if (item.context) bits.push(`context=${item.context}`);
		return bits.join(" · ");
	});

	const suggestionLines = (input.suggestions ?? []).map((item, index) => {
		return `${index + 1}. ${item.source}:${item.line} · ${item.expected} → ${item.suggestedReplacement} (${item.layer})`;
	});

	const issueLines = (input.issues ?? []).map((item, index) => {
		return `${index + 1}. ${item.source}:${item.line} · ${item.status} · ${item.targetRaw}`;
	});

	const copy = zh
		? {
				role: "请帮我修复当前知识库中失效的双链。",
				vault: `知识库路径：${input.vaultPath}`,
				taskTitle: "任务：",
				tasks: [
					"- 检查列出的失效链接，必要时阅读链接附近的笔记。",
					"- 在知识库中搜索或读取相关文件，找到正确的链接目标。",
					"- 逐条列出文件路径、原链接和建议替换的链接。",
					"- 在我明确同意之前，不要修改任何文件。",
					"- 只修改链接目标或锚点，保留显示文字。",
					"- 保持 Obsidian 兼容的 [[wikilink]] / Markdown 链接写法。",
				],
				residualTitle: "无法自动修复的链接：",
				suggestionTitle: "知识库诊断给出的修复建议（仅供参考）：",
				issueTitle: "诊断出的全部双链问题：",
				closing: "请只回复按序号排列的修改计划，等我确认后再写入。",
			}
		: {
				role: "You are helping repair broken Vault-local wiki links in Agentero.",
				vault: `Vault path: ${input.vaultPath}`,
				taskTitle: "Task:",
				tasks: [
					"- Read the listed broken links (and nearby note content if needed).",
					"- Use Vault tools reasonably (read/search files) to find the correct targets.",
					"- Propose a concrete fix list first: for each item, show old → new link text and file path.",
					"- Do NOT modify files until I explicitly approve the plan.",
					"- Prefer minimal edits (only the link target / fragment text).",
					"- Keep Obsidian-compatible [[wikilinks]] / Markdown links as written.",
				],
				residualTitle:
					"Links that lightweight Doctor probe could not fix safely:",
				suggestionTitle:
					"Optional context — Doctor already proposed these lightweight fixes (may already be selected in UI):",
				issueTitle: "All diagnosed wiki-link issues:",
				closing:
					"When ready, reply with a numbered plan only. Wait for my OK before writing.",
			};

	const sections = [
		copy.role,
		copy.vault,
		"",
		copy.taskTitle,
		...copy.tasks,
		"",
	];

	if (residualLines.length > 0) {
		sections.push(copy.residualTitle, ...residualLines, "");
	}

	if (suggestionLines.length > 0) {
		sections.push(copy.suggestionTitle, ...suggestionLines, "");
	}

	if (residualLines.length === 0 && issueLines.length > 0) {
		sections.push(copy.issueTitle, ...issueLines, "");
	}

	sections.push(copy.closing);

	return sections.join("\n");
}
