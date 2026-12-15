import type { IconNode } from "lucide-react";

export type ContextPathIconName =
	| "book-marked"
	| "file-code-2"
	| "file-image"
	| "file-json"
	| "file-text"
	| "file-type-2"
	| "folder"
	| "rss"
	| "scroll-text"
	| "sigma"
	| "table"
	| "telescope";

/**
 * Lucide glyph nodes for the imperative composer-chip renderer (contenteditable
 * chips cannot mount React icons); keep in sync with `contextPathIconName`.
 */
export const CONTEXT_PATH_ICON_NODES: Record<ContextPathIconName, IconNode> = {
	"book-marked": [
		[
			"path",
			{
				d: "M10 2v7.751a.25.25 0 0 0 .407.195l2.28-1.834a.5.5 0 0 1 .627 0l2.28 1.834A.25.25 0 0 0 16 9.751V2",
			},
		],
		[
			"path",
			{
				d: "M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20",
			},
		],
	],
	"file-code-2": [
		[
			"path",
			{
				d: "M4 12.15V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2h-3.35",
			},
		],
		["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
		["path", { d: "m5 16-3 3 3 3" }],
		["path", { d: "m9 22 3-3-3-3" }],
	],
	"file-image": [
		[
			"path",
			{
				d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
			},
		],
		["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
		["circle", { cx: "10", cy: "12", r: "2" }],
		["path", { d: "m20 17-1.296-1.296a2.41 2.41 0 0 0-3.408 0L9 22" }],
	],
	"file-json": [
		[
			"path",
			{
				d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
			},
		],
		["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
		[
			"path",
			{
				d: "M10 12a1 1 0 0 0-1 1v1a1 1 0 0 1-1 1 1 1 0 0 1 1 1v1a1 1 0 0 0 1 1",
			},
		],
		[
			"path",
			{
				d: "M14 18a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1 1 1 0 0 1-1-1v-1a1 1 0 0 0-1-1",
			},
		],
	],
	"file-text": [
		[
			"path",
			{
				d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
			},
		],
		["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
		["path", { d: "M10 9H8" }],
		["path", { d: "M16 13H8" }],
		["path", { d: "M16 17H8" }],
	],
	"file-type-2": [
		[
			"path",
			{
				d: "M12 22h6a2 2 0 0 0 2-2V8a2.4 2.4 0 0 0-.706-1.706l-3.588-3.588A2.4 2.4 0 0 0 14 2H6a2 2 0 0 0-2 2v6",
			},
		],
		["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
		[
			"path",
			{
				d: "M3 16v-1.5a.5.5 0 0 1 .5-.5h7a.5.5 0 0 1 .5.5V16",
			},
		],
		["path", { d: "M6 22h2" }],
		["path", { d: "M7 14v8" }],
	],
	folder: [
		[
			"path",
			{
				d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
			},
		],
	],
	rss: [
		["path", { d: "M4 11a9 9 0 0 1 9 9" }],
		["path", { d: "M4 4a16 16 0 0 1 16 16" }],
		["circle", { cx: "5", cy: "19", r: "1" }],
	],
	"scroll-text": [
		["path", { d: "M15 12h-5" }],
		["path", { d: "M15 8h-5" }],
		["path", { d: "M19 17V5a2 2 0 0 0-2-2H4" }],
		[
			"path",
			{
				d: "M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3",
			},
		],
	],
	sigma: [
		[
			"path",
			{
				d: "M18 7V5a1 1 0 0 0-1-1H6.5a.5.5 0 0 0-.4.8l4.5 6a2 2 0 0 1 0 2.4l-4.5 6a.5.5 0 0 0 .4.8H17a1 1 0 0 0 1-1v-2",
			},
		],
	],
	table: [
		["path", { d: "M12 3v18" }],
		["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
		["path", { d: "M3 9h18" }],
		["path", { d: "M3 15h18" }],
	],
	telescope: [
		[
			"path",
			{
				d: "m10.065 12.493-6.18 1.318a.934.934 0 0 1-1.108-.702l-.537-2.15a1.07 1.07 0 0 1 .691-1.265l13.504-4.44",
			},
		],
		["path", { d: "m13.56 11.747 4.332-.924" }],
		["path", { d: "m16 21-3.105-6.21" }],
		[
			"path",
			{
				d: "M16.485 5.94a2 2 0 0 1 1.455-2.425l1.09-.272a1 1 0 0 1 1.212.727l1.515 6.06a1 1 0 0 1-.727 1.213l-1.09.272a2 2 0 0 1-2.425-1.455z",
			},
		],
		["path", { d: "m6.158 8.633 1.114 4.456" }],
		["path", { d: "m8 21 3.105-6.21" }],
		["circle", { cx: "12", cy: "13", r: "2" }],
	],
};
