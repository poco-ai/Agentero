import { describe, expect, it } from "vitest";
import { countWords } from "@/lib/markdown/stats";
import {
	acceptHunk,
	applyHunkAccept,
	applyHunkRevert,
	buildModifiedBlockMarkdown,
	computeDiffChanges,
	computeProseDiff,
	computeTextChangeStats,
	computeUnifiedDiff,
	diffCjkInline,
	revertHunk,
	splitCjkClauses,
	tokenizeWords,
} from "@/lib/review/cjk-diff";

describe("cjk-diff", () => {
	it("splits Chinese and Latin clauses while preserving punctuation and decimals", () => {
		const text =
			"本文提出了一种高效方法，在3.14秒内完成推理。实验结果表明，准确率显著提升！";
		const clauses = splitCjkClauses(text);
		expect(clauses).toEqual([
			"本文提出了一种高效方法，",
			"在3.14秒内完成推理。",
			"实验结果表明，",
			"准确率显著提升！",
		]);
	});

	it("keeps unchanged Chinese sentences equal when only one clause changes", () => {
		const before =
			"本文研究了大模型在科研阅读中的应用。我们的方法在三个公开数据集上取得了领先效果，显著降低了人工成本。最后讨论了未来的研究方向。";
		const after =
			"本文研究了大模型在科研阅读中的应用。我们的方法在五个多语言数据集上取得了领先效果，显著降低了人工成本。最后讨论了未来的研究方向。";

		const segments = diffCjkInline(before, after);
		const equalText = segments
			.filter((s) => s.kind === "equal")
			.map((s) => s.text)
			.join("");
		const deletedText = segments
			.filter((s) => s.kind === "delete")
			.map((s) => s.text)
			.join("");
		const insertedText = segments
			.filter((s) => s.kind === "insert")
			.map((s) => s.text)
			.join("");

		expect(equalText).toContain("本文研究了大模型在科研阅读中的应用。");
		expect(equalText).toContain(
			"显著降低了人工成本。最后讨论了未来的研究方向。",
		);
		expect(deletedText).toBe("三公开");
		expect(insertedText).toBe("五多语言");
	});

	it("builds unified hunks with collapsed context and exact hunk accept/revert", () => {
		const before = [
			"line 1",
			"line 2",
			"line 3",
			"line 4",
			"line 5",
			"line 6",
			"line 7",
			"line 8",
			"line 9",
			"line 10",
			"line 11",
			"line 12",
		].join("\n");
		const after = [
			"line 1 edited",
			"line 2",
			"line 3",
			"line 4",
			"line 5",
			"line 6",
			"line 7",
			"line 8",
			"line 9",
			"line 10",
			"line 11",
			"line 12 edited",
		].join("\n");

		const diff = computeUnifiedDiff(before, after, 2);
		expect(diff.hasChanges).toBe(true);
		expect(diff.hunks).toHaveLength(2);
		expect(diff.items.some((item) => item.kind === "collapsed")).toBe(true);

		// Reverting hunk 0 restores line 1 while keeping line 12 edited.
		const revertedFirst = applyHunkRevert(before, after, diff.hunks[0]);
		expect(revertedFirst.split("\n")[0]).toBe("line 1");
		expect(revertedFirst.split("\n")[11]).toBe("line 12 edited");

		// Accepting hunk 0 advances baseline line 1 while leaving hunk 1 pending.
		const acceptedFirst = applyHunkAccept(before, after, diff.hunks[0]);
		const remaining = computeUnifiedDiff(acceptedFirst, after, 2);
		expect(remaining.hunks).toHaveLength(1);
		expect(remaining.hunks[0].oldStart).toBeGreaterThan(8);
	});

	it("builds prose diff blocks and isolates changed paragraphs for filtering", () => {
		const before = [
			"# 摘要",
			"",
			"第一段保持完全不变，用于验证过滤功能。",
			"",
			"第二段包含旧的实验结论，需要进一步修改。其余句子保持不变。",
			"",
			"第三段也将被删除。",
		].join("\n");

		const after = [
			"# 摘要",
			"",
			"第一段保持完全不变，用于验证过滤功能。",
			"",
			"第二段包含最新的消融实验结论，已经补充完整。其余句子保持不变。",
			"",
			"新增的第四段总结了核心贡献。",
		].join("\n");

		const prose = computeProseDiff(before, after);
		expect(prose.totalCount).toBe(5);
		expect(prose.changedCount).toBe(3);

		const modified = prose.blocks.find((b) => b.kind === "modified");
		expect(modified).toBeDefined();
		expect(
			modified?.segments.some(
				(s) => s.kind === "equal" && s.text.includes("其余句子保持不变。"),
			),
		).toBe(true);
		expect(prose.blocks.some((b) => b.kind === "deleted")).toBe(true);
		expect(prose.blocks.some((b) => b.kind === "added")).toBe(true);
	});

	it("handles identical, added, and deleted empty files cleanly", () => {
		expect(computeUnifiedDiff("same\n", "same\n").hasChanges).toBe(false);
		const added = computeUnifiedDiff("", "hello\nworld\n");
		expect(added.addedLines).toBe(2);
		expect(added.removedLines).toBe(0);
		expect(applyHunkRevert("", "hello\nworld\n", added.hunks[0])).toBe("");

		const deleted = computeUnifiedDiff("bye\n", "");
		expect(deleted.removedLines).toBe(1);
		expect(applyHunkRevert("bye\n", "", deleted.hunks[0])).toBe("bye\n");
	});

	it("supports zero-context source changed-only diff and structured Markdown block types", () => {
		const before = [
			"# 标题",
			"",
			"- 第一项",
			"- 第二项旧内容",
			"",
			"> 引用段落",
			"",
			"| 列A | 列B |",
			"| --- | --- |",
			"| 1 | 2 |",
		].join("\n");
		const after = [
			"# 标题",
			"",
			"- 第一项",
			"- 第二项新内容",
			"",
			"> 引用段落",
			"",
			"| 列A | 列B |",
			"| --- | --- |",
			"| 1 | 2 |",
		].join("\n");

		// Zero-context unified diff (Source mode with "Changed only" ON) emits no context lines.
		const sourceChangedOnly = computeUnifiedDiff(before, after, 0);
		expect(sourceChangedOnly.hunks).toHaveLength(1);
		expect(
			sourceChangedOnly.hunks[0].lines.every((l) => l.kind !== "context"),
		).toBe(true);
		expect(applyHunkRevert(before, after, sourceChangedOnly.hunks[0])).toBe(
			before,
		);
		expect(applyHunkAccept(before, after, sourceChangedOnly.hunks[0])).toBe(
			after,
		);

		// Prose diff classifies heading, listItem, blockquote, and table blocks cleanly.
		const prose = computeProseDiff(before, after);
		expect(prose.blocks.map((b) => b.blockType)).toEqual([
			"heading",
			"listItem",
			"listItem",
			"blockquote",
			"table",
		]);
		expect(prose.changedCount).toBe(1);
		expect(prose.blocks[2].kind).toBe("modified");
		expect(prose.blocks[2].beforeText).toBe("第二项旧内容");
		expect(prose.blocks[2].afterText).toBe("第二项新内容");
		expect(buildModifiedBlockMarkdown(prose.blocks[2])).toBe(
			'- 第二项<del data-diff="1">旧</del><ins data-diff="1">新</ins>内容',
		);
	});

	it("skips inline ins/del injection when an edit splits inline code or math spans", () => {
		const codeEdit = computeProseDiff(
			"请检查 `alpha_old` 的输出。",
			"请检查 `alpha_new` 的输出。",
		);
		expect(codeEdit.blocks[0].kind).toBe("modified");
		expect(buildModifiedBlockMarkdown(codeEdit.blocks[0])).toBeNull();

		const mathEdit = computeProseDiff(
			"准确率达到 $76\\%$。",
			"准确率达到 $75.6\\%$。",
		);
		expect(mathEdit.blocks[0].kind).toBe("modified");
		expect(buildModifiedBlockMarkdown(mathEdit.blocks[0])).toBeNull();

		const proseWithIntactCode = computeProseDiff(
			"本文使用 `user_agent` 评估旧方案。",
			"本文使用 `user_agent` 评估新方案。",
		);
		expect(buildModifiedBlockMarkdown(proseWithIntactCode.blocks[0])).toBe(
			'本文使用 `user_agent` 评估<del data-diff="1">旧</del><ins data-diff="1">新</ins>方案。',
		);
	});

	it("counts actual fine-grained text changes matching markdown word stats", () => {
		// Replacing a 2-char Chinese word inside a long paragraph counts +2 -2, not +1 -1 line count.
		const before =
			"第一段介绍整体方案以及主要实验设定，其余上百字正文均保持完全一致。";
		const after =
			"第一段介绍整体架构以及主要实验设定，其余上百字正文均保持完全一致。";
		expect(computeTextChangeStats(before, after)).toEqual({
			addedWords: 2,
			removedWords: 2,
		});

		const unified = computeUnifiedDiff(before, after);
		expect(unified.addedWords).toBe(2);
		expect(unified.removedWords).toBe(2);

		// Mixed Chinese + English matches src/lib/markdown/stats.ts countWords.
		const mixed = "使用Python编程";
		expect(tokenizeWords(mixed).length).toBe(countWords(mixed));
		expect(
			computeTextChangeStats(
				"使用Python评估旧模型性能。",
				"使用Rust评估最新模型性能。",
			),
		).toEqual({ addedWords: 3, removedWords: 2 });

		// Paragraph reflow across lines does not double-count unchanged words.
		expect(
			computeTextChangeStats(
				"第一句保持不变，第二句也保持不变。\n",
				"第一句保持不变，\n第二句略作修改。\n",
			),
		).toEqual({ addedWords: 4, removedWords: 5 });

		// Whole-file add / delete counts words cleanly without inflating Markdown markers.
		expect(computeTextChangeStats("", "# 摘要\n\nHello world\n")).toEqual({
			addedWords: 4,
			removedWords: 0,
		});
		expect(computeTextChangeStats("删除这段文字。", "")).toEqual({
			addedWords: 0,
			removedWords: 6,
		});
	});

	it("keeps separate change ranges independent even when fewer than 6 unchanged lines separate them", () => {
		for (const gap of [1, 2, 4, 6]) {
			const shared = Array.from(
				{ length: gap },
				(_, i) => `unchanged ${i + 1}`,
			);
			const before = [
				"header",
				"first old line",
				...shared,
				"second old line",
				"footer",
			].join("\n");
			const after = [
				"header",
				"first new line",
				...shared,
				"second new line",
				"footer",
			].join("\n");

			const unified = computeUnifiedDiff(before, after, 3);
			expect(unified.hunks).toHaveLength(2);
			expect(unified.changes).toHaveLength(2);
			expect(computeDiffChanges(before, after)).toHaveLength(2);

			// Unchanged lines between the two changes stay visible as context, not inside either hunk.
			expect(
				unified.hunks[0].lines.every((line) => line.kind !== "context"),
			).toBe(true);
			expect(
				unified.hunks[1].lines.every((line) => line.kind !== "context"),
			).toBe(true);
			expect(
				unified.items.some(
					(item) => item.kind === "context" && item.lines.length === gap,
				),
			).toBe(true);

			// Accepting change 0 leaves change 1 pending and untouched.
			const acceptedFirst = acceptHunk(before, after, unified.changes[0]);
			const afterAcceptFirst = computeDiffChanges(acceptedFirst, after);
			expect(afterAcceptFirst).toHaveLength(1);
			expect(afterAcceptFirst[0].beforeLines[0].text).toBe("second old line");
			expect(afterAcceptFirst[0].afterLines[0].text).toBe("second new line");

			// Reverting change 1 restores only change 1 and preserves change 0.
			const revertedSecond = revertHunk(before, after, unified.changes[1]);
			const afterRevertSecond = computeDiffChanges(before, revertedSecond);
			expect(afterRevertSecond).toHaveLength(1);
			expect(afterRevertSecond[0].beforeLines[0].text).toBe("first old line");
			expect(afterRevertSecond[0].afterLines[0].text).toBe("first new line");
		}
	});
});
