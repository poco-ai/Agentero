import { expect, it } from "vitest";
import { basenameOf } from "@/lib/core/path";
import type { FileNode } from "@/lib/vault/types";
import type { WikiSearchCandidate } from "@/lib/wiki/api";
import {
	collectSidebarSearchFiles,
	rankSidebarSearchFiles,
	sidebarFileTarget,
	sidebarLauncherFileTarget,
	sidebarPaperForPdf,
} from "@/lib/workspace/sidebar-files";

it("ranks the source PDF by paper title and hides generated translation PDFs", () => {
	const vault = "/vault";
	const paper = "papers/topic/paper";
	const original = `${paper}/paper.pdf`;
	const translated = `${paper}/translations/translated.pdf`;
	const bilingual = `${paper}/translations/bilingual.pdf`;
	const other = "notes/translations/translated.pdf";
	const related = `${paper}/translations/appendix.pdf`;
	const tree: FileNode[] = [
		translated,
		bilingual,
		original,
		other,
		related,
	].map((path) => ({
		id: path,
		name: basenameOf(path),
		path,
		kind: "file",
	}));
	const files = collectSidebarSearchFiles(
		tree,
		vault,
		new Map([[paper, { title: "Reading companion" }]]),
	);
	expect(files.map((file) => file.vaultRelPath)).toEqual([
		original,
		other,
		related,
	]);
	const hits: WikiSearchCandidate[] = [translated, bilingual].map((path) => ({
		kind: "file",
		path,
		label: "Reading companion",
		insertText: path,
	}));
	expect(
		rankSidebarSearchFiles(vault, "Reading companion", files, hits)[0],
	).toEqual({
		kind: "pdf",
		vaultRelPath: original,
		label: "Reading companion",
	});
	for (const path of [translated, bilingual]) {
		expect(rankSidebarSearchFiles(vault, path, [], hits)).toEqual([]);
		expect(sidebarLauncherFileTarget(vault, `${vault}/${path}`)).toBeNull();
		expect(sidebarFileTarget(vault, `${vault}/${path}`)).toEqual({
			kind: "pdf",
			vaultRelPath: path,
		});
	}
});

it("gives only the canonical paper PDF ownership of paper translation", () => {
	const paper = "/vault/papers/topic/paper";
	const paperFolders = [paper];
	expect(sidebarPaperForPdf(`${paper}/paper.pdf`, paperFolders)).toBe(paper);
	for (const relative of [
		"paper.PDF",
		"appendix.pdf",
		"attachments/paper.pdf",
		"translations/translated.pdf",
	]) {
		expect(sidebarPaperForPdf(`${paper}/${relative}`, paperFolders)).toBeNull();
	}
});
