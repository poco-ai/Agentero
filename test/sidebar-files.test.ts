import { expect, it } from "vitest";
import { basenameOf } from "@/lib/core/path";
import type { FileNode } from "@/lib/vault/types";
import type { WikiSearchCandidate } from "@/lib/wiki/api";
import {
	collectSidebarPickerTree,
	collectSidebarSearchFiles,
	filterSidebarPickerTree,
	rankSidebarSearchFiles,
	sidebarFileTarget,
	sidebarLauncherFileTarget,
	sidebarPaperForPdf,
} from "@/lib/workspace/sidebar-files";

function file(path: string): FileNode {
	return { id: path, name: basenameOf(path), path, kind: "file" };
}

function dir(path: string, children: FileNode[]): FileNode {
	return {
		id: path,
		name: basenameOf(path),
		path,
		kind: "directory",
		children,
	};
}

function paths(nodes: FileNode[]): string[] {
	return nodes.map((node) => node.path);
}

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

it("collects a picker tree with only directories and openable files", () => {
	const vault = "/vault";
	const tree: FileNode[] = [
		dir("/vault/papers", [
			dir("/vault/papers/topic", [
				dir("/vault/papers/topic/paper", [
					file("/vault/papers/topic/paper/paper.pdf"),
					file("/vault/papers/topic/paper/notes.md"),
					file("/vault/papers/topic/paper/metadata.json"),
					dir("/vault/papers/topic/paper/translations", [
						file("/vault/papers/topic/paper/translations/translated.pdf"),
					]),
				]),
				dir("/vault/papers/topic/notes-only", [
					file("/vault/papers/topic/notes-only/notes.md"),
				]),
			]),
		]),
		dir("/vault/notes", [
			file("/vault/notes/draft.mdx"),
			file("/vault/notes/page.html"),
			file("/vault/notes/cover.png"),
			file("/vault/notes/readme.txt"),
			{
				id: "/vault/notes/lazy",
				name: "lazy",
				path: "/vault/notes/lazy",
				kind: "directory",
				children: [],
				childrenPending: true,
			},
		]),
		dir("/vault/data", [file("/vault/data/table.csv")]),
		file("/vault/loose.pdf"),
		file("/vault/loose.png"),
	];
	const picked = collectSidebarPickerTree(tree, vault);
	expect(paths(picked)).toEqual([
		"/vault/papers",
		"/vault/notes",
		"/vault/loose.pdf",
	]);
	const papersFolder = picked[0];
	expect(paths(papersFolder.children ?? [])).toEqual(["/vault/papers/topic"]);
	const topic = papersFolder.children?.[0];
	expect(paths(topic?.children ?? [])).toEqual([
		"/vault/papers/topic/paper",
		"/vault/papers/topic/notes-only",
	]);
	expect(paths(picked[1].children ?? [])).toEqual([
		"/vault/notes/draft.mdx",
		"/vault/notes/page.html",
		"/vault/notes/lazy",
	]);
});

it("filters the picker tree by file label, path, and paper title", () => {
	const vault = "/vault";
	const papers = new Map([
		["papers/topic/paper", { title: "Reading companion" }],
	]);
	const tree = collectSidebarPickerTree(
		[
			dir("/vault/papers", [
				dir("/vault/papers/topic", [
					dir("/vault/papers/topic/paper", [
						file("/vault/papers/topic/paper/paper.pdf"),
						file("/vault/papers/topic/paper/notes.md"),
					]),
					dir("/vault/papers/topic/other", [
						file("/vault/papers/topic/other/paper.pdf"),
					]),
				]),
			]),
			dir("/vault/notes", [file("/vault/notes/draft.md")]),
		],
		vault,
	);
	const byTitle = filterSidebarPickerTree(tree, vault, "reading", papers);
	expect(paths(byTitle)).toEqual(["/vault/papers"]);
	expect(paths(byTitle[0].children?.[0].children ?? [])).toEqual([
		"/vault/papers/topic/paper",
	]);
	const byPath = filterSidebarPickerTree(tree, vault, "draft", papers);
	expect(paths(byPath)).toEqual(["/vault/notes"]);
	expect(filterSidebarPickerTree(tree, vault, "missing", papers)).toEqual([]);
});

it("keeps lazy folder shells so deeper files stay reachable", () => {
	const vault = "/vault";
	const tree: FileNode[] = [
		dir("/vault/writing", [
			{
				id: "/vault/writing/chapter",
				name: "chapter",
				path: "/vault/writing/chapter",
				kind: "directory",
				children: [],
				childrenPending: true,
			},
		]),
	];
	expect(paths(collectSidebarPickerTree(tree, vault))).toEqual([
		"/vault/writing",
	]);
	expect(
		paths(collectSidebarPickerTree(tree, vault)[0].children ?? []),
	).toEqual(["/vault/writing/chapter"]);
	const filtered = filterSidebarPickerTree(tree, vault, "draft", new Map());
	expect(paths(filtered)).toEqual(["/vault/writing"]);
	expect(paths(filtered[0].children ?? [])).toEqual(["/vault/writing/chapter"]);
});
