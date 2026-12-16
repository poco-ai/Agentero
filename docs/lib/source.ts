import type * as PageTree from "fumadocs-core/page-tree";
import { loader } from "fumadocs-core/source";
import { metaSchema, pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";
import { z } from "zod";

const docs = defineDocs({
	dir: "content/docs",
	docs: {
		schema: pageSchema.extend({
			/** Browser title used by the MkDocs site, kept for search results. */
			meta_title: z.string().optional(),
			/** Short label shown in the sidebar instead of the page heading. */
			nav_title: z.string().optional(),
			/** Episode number for the future video overlay. */
			episode: z.string().optional(),
		}),
	},
	meta: {
		schema: metaSchema,
	},
});

export const source = loader({
	baseUrl: "/",
	source: docs.toFumadocsSource(),
});

const navTitles = new Map(
	source
		.getPages()
		.flatMap((page) =>
			page.data.nav_title ? [[page.url, page.data.nav_title] as const] : [],
		),
);

function renameItem(item: PageTree.Item): PageTree.Item {
	return { ...item, name: navTitles.get(item.url) ?? item.name };
}

function renameNode(node: PageTree.Node): PageTree.Node {
	if (node.type === "page") return renameItem(node);
	if (node.type === "folder") {
		return {
			...node,
			children: node.children.map(renameNode),
			index: node.index ? renameItem(node.index) : undefined,
		};
	}
	return node;
}

const rawTree = source.getPageTree();

/** The `/usage` folder only groups URLs; promote its children into the sidebar root while keeping group folders and separators intact. */
function promoteUsage(nodes: PageTree.Node[]): PageTree.Node[] {
	return nodes.flatMap((node) => {
		if (node.type === "folder" && node.$ref?.folder === "usage") {
			return node.children;
		}
		return [node];
	});
}

export const pageTree: PageTree.Root = {
	...rawTree,
	children: promoteUsage(rawTree.children.map(renameNode)),
};
