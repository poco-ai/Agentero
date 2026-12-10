/**
 * Portable wikilink syntax and Markdown round-trip rules.
 *
 * This module deliberately has no React/component imports so Markdown parsing
 * can be reused by both the primary editor and read-only embed projections
 * without creating a component registration cycle.
 */

/**
 * Strip CommonMark-style escapes (esp. `\_`) that mdast `state.safe` injects
 * when serializing wiki-link targets. Paths like `papers/10_1007_…/NOTES` must
 * not become `papers/10\_1007\_…/NOTES` or resolution falls back to ambiguous
 * stem matches (e.g. many `NOTES`).
 *
 * Only ASCII punctuation is escapable in CommonMark, so a Windows relative
 * target such as `..\NOTES` keeps its separators instead of losing `\N`.
 */
export function unescapeWikiLinkText(raw: string): string {
	return raw.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

/**
 * Escape a display alias so it survives the `[[target|alias]]` round trip.
 * `\` must go first or it would escape the escapes; `]` would otherwise close
 * the body and `|` would start a second alias.
 */
export function escapeWikiLinkAlias(alias: string): string {
	return alias.replace(/[\\[\]|]/g, "\\$&");
}

/** mdast node produced by `@flowershow/remark-wiki-link`. */
type MdWikiLink = {
	type: string;
	value?: string;
	data?: {
		alias?: string;
		hProperties?: Record<string, unknown>;
	};
};

export type WikiSlateNode = {
	type: "wikiLink";
	value: string;
	heading?: string | null;
	alias?: string | null;
	embed?: boolean;
	children: { text: string }[];
};

export type WikiLinkDraftText = {
	text: string;
	wikiLinkDraft: true;
};

/**
 * Split a wikilink main body (no alias) into target + fragment suffix.
 * - `#…` → heading / `^block` / `@annotation` (fragment keeps leading ^/@ when present)
 * - sugar `target@id` → heading field `@id` so serialization can prefer sugar form
 */
export function splitWikiLinkTarget(raw: string): {
	target: string;
	heading: string;
} {
	// Unescape the whole body first so path segments with `_` survive a prior
	// serialize that ran through mdast `state.safe` (not only the annotation id).
	const text = unescapeWikiLinkText(raw);
	const h = text.indexOf("#");
	if (h >= 0) {
		return { target: text.slice(0, h), heading: text.slice(h + 1) };
	}
	const at = text.lastIndexOf("@");
	if (at >= 0) {
		const id = text.slice(at + 1).trim();
		// nanoid may include `_`; mirror Host `is_valid_annotation_id`.
		if (id.length > 0 && /^[\p{L}\p{N}_-]+$/u.test(id)) {
			return { target: text.slice(0, at), heading: `@${id}` };
		}
	}
	return { target: text, heading: "" };
}

function findWikiLinkAliasSeparator(raw: string): number {
	for (let index = 0; index < raw.length; index += 1) {
		if (raw[index] !== "|") continue;
		// An odd run of backslashes escapes the pipe; an even run escapes itself
		// and leaves the pipe as a real separator.
		let backslashes = 0;
		for (let i = index - 1; i >= 0 && raw[i] === "\\"; i -= 1) backslashes += 1;
		if (backslashes % 2 === 0) return index;
	}
	return -1;
}

/** Convert the structured display node into the portable text a user edits. */
export function wikiLinkToMarkdown(node: {
	value: string;
	heading?: string | null;
	alias?: string | null;
	embed?: boolean;
}): string {
	let target = node.value;
	if (node.heading) {
		// Prefer sugar `target@id`, or same-note `[[@id]]` when value is empty.
		target = node.heading.startsWith("@")
			? node.value
				? `${node.value}${node.heading}`
				: node.heading
			: node.value
				? `${node.value}#${node.heading}`
				: `#${node.heading}`;
	}
	const alias = node.alias ? `|${escapeWikiLinkAlias(node.alias)}` : "";
	return `${node.embed ? "!" : ""}[[${target}${alias}]]`;
}

/**
 * Parse only a complete inline Wikilink. Partial or malformed edit text must
 * remain ordinary Markdown text, so users never lose an in-progress edit.
 */
export function parseWikiLinkMarkdown(raw: string): WikiSlateNode | null {
	const match = raw.match(/^(!?)\[\[((?:\\.|[^\]\\\n])+)\]\]$/);
	if (!match) return null;
	const [, embedMarker, body] = match;
	const pipe = findWikiLinkAliasSeparator(body);
	const targetWithHeading = pipe < 0 ? body : body.slice(0, pipe);
	const aliasText =
		pipe < 0 ? null : unescapeWikiLinkText(body.slice(pipe + 1));
	if (targetWithHeading.endsWith("#") || aliasText === "") return null;
	const { target, heading } = splitWikiLinkTarget(targetWithHeading);
	if (!target && !heading) return null;
	const parsed: Omit<WikiSlateNode, "children"> = {
		type: "wikiLink",
		value: target,
		heading: heading || undefined,
		alias: aliasText,
		embed: embedMarker === "!",
	};
	return {
		...parsed,
		children: [{ text: wikiLinkToMarkdown(parsed) }],
	};
}

export function isWikiLinkDraftText(node: unknown): node is WikiLinkDraftText {
	return (
		typeof node === "object" &&
		node !== null &&
		"text" in node &&
		"wikiLinkDraft" in node &&
		(node as { wikiLinkDraft?: unknown }).wikiLinkDraft === true
	);
}

/** The editable target range, excluding the `[[` / `]]` delimiters. */
export function wikiLinkDraftEditableBounds(raw: string): {
	start: number;
	end: number;
} {
	return {
		start: raw.startsWith("![[") ? 3 : 2,
		end: Math.max(raw.length - 2, 0),
	};
}

/**
 * Source syntax stays visible only while the caret is on one of its characters.
 * Offsets 0 and `raw.length` are outside the source and must project immediately.
 */
export function isWikiLinkDraftEditingOffset(
	raw: string,
	offset: number,
): boolean {
	return offset > 0 && offset < raw.length;
}

export function wikiLinkDraftExteriorPlacement(
	raw: string,
	offset: number,
): "before" | "after" | null {
	if (offset === 0) return "before";
	if (offset === raw.length) return "after";
	return null;
}

export function isWikiLinkNode(node: unknown): node is WikiSlateNode {
	return (
		typeof node === "object" &&
		node !== null &&
		(node as { type?: unknown }).type === "wikiLink" &&
		typeof (node as { value?: unknown }).value === "string"
	);
}

/** Return the editable Markdown source retained by a stable Wikilink node. */
export function wikiLinkNodeSource(node: WikiSlateNode): string {
	return node.children
		.map((child) => (typeof child.text === "string" ? child.text : ""))
		.join("");
}

/** Whether cached navigation attributes already match the editable source. */
export function wikiLinkNodeMatchesSource(
	node: WikiSlateNode,
	parsed: WikiSlateNode,
): boolean {
	return (
		node.value === parsed.value &&
		(node.heading ?? undefined) === (parsed.heading ?? undefined) &&
		(node.alias ?? null) === (parsed.alias ?? null) &&
		(node.embed === true) === (parsed.embed === true)
	);
}

function toSlate(node: MdWikiLink, embed: boolean): WikiSlateNode {
	const raw = node.value ?? "";
	const { target, heading } = splitWikiLinkTarget(raw);
	let alias = node.data?.alias ?? null;
	if (typeof alias === "string") {
		alias = unescapeWikiLinkText(alias);
	}
	if (embed) {
		const width = node.data?.hProperties?.["data-fs-width"];
		const height = node.data?.hProperties?.["data-fs-height"];
		if (width || height) {
			alias = width && height ? `${width}x${height}` : String(width || height);
		}
	}
	const parsed: Omit<WikiSlateNode, "children"> = {
		type: "wikiLink",
		value: target,
		heading: heading || undefined,
		alias,
		embed,
	};
	return {
		...parsed,
		children: [{ text: wikiLinkToMarkdown(parsed) }],
	};
}

/**
 * Build the mdast `value` for a wiki link / embed.
 * Prefer sugar `target@id` for annotations (matches copy-from-panel + Obsidian);
 * other fragments keep `target#fragment`.
 */
function wikiLinkMdastMain(node: {
	value: string;
	heading?: string | null;
}): string {
	if (!node.heading) return node.value;
	if (node.heading.startsWith("@")) {
		return node.value ? `${node.value}${node.heading}` : node.heading;
	}
	return node.value ? `${node.value}#${node.heading}` : `#${node.heading}`;
}

function serializeWikiLinkNode(node: {
	value: string;
	heading?: string | null;
	alias?: string | null;
	embed?: boolean;
}) {
	const value = wikiLinkMdastMain(node);
	const data: { alias?: string } = {};
	if (node.alias) data.alias = node.alias;
	return { type: node.embed ? "embed" : "wikiLink", value, data };
}

/**
 * Emit `[[…]]` / `![[…]]` without mdast `state.safe`.
 *
 * `@flowershow/remark-wiki-link` uses `state.safe` which escapes `_` under
 * Plate's `emphasis: "_"` stringify option. Vault paths with underscores then
 * round-trip incorrectly on save/reopen.
 */
function formatWikiLinkMdastLiteral(
	node: {
		value?: string | null;
		data?: { alias?: string; hProperties?: Record<string, unknown> };
	},
	embed: boolean,
	aliasDivider = "|",
): string {
	const main = unescapeWikiLinkText(String(node.value ?? ""));
	const width = node.data?.hProperties?.["data-fs-width"];
	const height = node.data?.hProperties?.["data-fs-height"];
	let aliasOrDimensions = "";
	if (embed && (width || height)) {
		aliasOrDimensions =
			width && height ? `${width}x${height}` : String(width || height || "");
	} else if (node.data?.alias) {
		aliasOrDimensions = escapeWikiLinkAlias(
			unescapeWikiLinkText(String(node.data.alias)),
		);
	}
	const open = embed ? "![[" : "[[";
	return aliasOrDimensions
		? `${open}${main}${aliasDivider}${aliasOrDimensions}]]`
		: `${open}${main}]]`;
}

/** Minimal unified processor surface used by remark plugin setup. */
type RemarkPluginThis = {
	data: () => Record<string, unknown[] | undefined>;
};

/**
 * Remark plugin (after `@flowershow/remark-wiki-link`) that replaces wiki/embed
 * toMarkdown handlers so path underscores are not re-escaped on save, and adds
 * an escape-aware tokenizer so escaped aliases survive a reopen.
 */
export function remarkWikiLinkLiteralPaths(this: RemarkPluginThis) {
	// unified binds `this` to the processor when the plugin is attached.
	const data = this.data();
	const add = (field: string, value: unknown) => {
		const existing = data[field];
		if (existing) existing.push(value);
		else data[field] = [value];
	};
	// Later extensions win the construct slot, so this runs before upstream's.
	add("micromarkExtensions", wikiLinkEscapeSyntax);
	const write = (
		node: MdWikiLink,
		_parent: unknown,
		state: { stack: string[] },
	) =>
		formatWikiLinkMdastLiteral(
			node,
			node.type === "embed",
			state.stack.includes("tableCell") ? "\\|" : "|",
		);
	add("toMarkdownExtensions", { handlers: { wikiLink: write, embed: write } });
	// GFM consumes a bare pipe as a cell boundary before parsing inline syntax.
	// An escaped pipe inside a table wikilink is therefore its alias separator.
	type WikiTree = MdWikiLink & { children?: WikiTree[] };
	function restoreTableAliases(node: WikiTree, inCell: boolean) {
		if (
			inCell &&
			(node.type === "wikiLink" || node.type === "embed") &&
			node.value
		) {
			const split = node.value.indexOf("\\|");
			if (split >= 0 && !node.data?.alias) {
				node.data = { ...node.data, alias: node.value.slice(split + 2) };
				node.value = node.value.slice(0, split);
			}
		}
		for (const child of node.children ?? [])
			restoreTableAliases(child, inCell || node.type === "tableCell");
	}
	return (tree: WikiTree) => restoreTableAliases(tree, false);
}

/**
 * Minimal micromark surface. `micromark-util-symbol` / `-character` are
 * transitive deps of remark, so the codes are spelled out here instead.
 */
type WikiCode = number | null;
type WikiState = (code: WikiCode) => WikiState | undefined;
type WikiEffects = {
	enter: (type: string) => unknown;
	exit: (type: string) => unknown;
	consume: (code: WikiCode) => void;
};

const CODE_BANG = 33;
const CODE_OPEN = 91;
const CODE_BACKSLASH = 92;
const CODE_CLOSE = 93;
const CODE_PIPE = 124;

/**
 * Escape-aware replacement for `@flowershow/remark-wiki-link`'s tokenizer,
 * which ends the target/alias at the first `]` or `|` even when escaped. An
 * alias carrying `\]` therefore fell back to literal text and the next save
 * escaped the whole token.
 *
 * Registered after upstream, so micromark tries this construct first and falls
 * back to upstream on `nok`. Token names match upstream's `fromMarkdown`
 * handlers. A `\` consumes the next code into the same token, so slices stay
 * raw and `toSlate` unescapes them; a body without backslashes tokenizes
 * exactly as upstream did.
 */
function escapeAwareWikiLink(embed: boolean) {
	const marker = embed ? "embedMarker" : "wikiLinkMarker";
	const outer = embed ? "embed" : "wikiLink";
	return (effects: WikiEffects, ok: WikiState, nok: WikiState): WikiState => {
		let openCount = 0;
		let closeCount = 0;
		let hasTargetChar = false;
		let hasAliasChar = false;
		return start;

		function start(code: WikiCode): WikiState | undefined {
			if (embed) {
				if (code !== CODE_BANG) return nok(code);
				effects.enter("embed");
				effects.enter("embedMarker");
				effects.consume(code);
				effects.exit("embedMarker");
				return firstBracket;
			}
			if (code !== CODE_OPEN) return nok(code);
			effects.enter("wikiLinkOpenSequence");
			return openSequence(code);
		}

		function firstBracket(code: WikiCode): WikiState | undefined {
			if (code !== CODE_OPEN) return nok(code);
			effects.enter("wikiLinkOpenSequence");
			return openSequence(code);
		}

		function openSequence(code: WikiCode): WikiState | undefined {
			if (code === CODE_OPEN) {
				effects.consume(code);
				openCount += 1;
				return openSequence;
			}
			if (openCount < 2) return nok(code);
			effects.exit("wikiLinkOpenSequence");
			if (!embed) effects.enter("wikiLink");
			effects.enter("wikiLinkData");
			effects.enter("wikiLinkTarget");
			return inTarget(code);
		}

		function inTarget(code: WikiCode): WikiState | undefined {
			if (code === null || code < 0) return nok(code);
			if (code === CODE_BACKSLASH) {
				effects.consume(code);
				return inTargetEscaped;
			}
			if (code === CODE_PIPE) {
				if (!hasTargetChar) return nok(code);
				effects.exit("wikiLinkTarget");
				effects.enter("wikiLinkAliasMarker");
				effects.consume(code);
				effects.exit("wikiLinkAliasMarker");
				effects.enter("wikiLinkAlias");
				return inAlias;
			}
			if (code === CODE_CLOSE) {
				if (!hasTargetChar) return nok(code);
				effects.exit("wikiLinkTarget");
				effects.exit("wikiLinkData");
				effects.enter(marker);
				closeCount = 0;
				return closeSequence(code);
			}
			hasTargetChar = true;
			effects.consume(code);
			return inTarget;
		}

		function inTargetEscaped(code: WikiCode): WikiState | undefined {
			if (code === null || code < 0) return nok(code);
			hasTargetChar = true;
			effects.consume(code);
			return inTarget;
		}

		function inAlias(code: WikiCode): WikiState | undefined {
			if (code === null || code < 0) return nok(code);
			if (code === CODE_BACKSLASH) {
				effects.consume(code);
				return inAliasEscaped;
			}
			if (code === CODE_CLOSE) {
				if (!hasAliasChar) return nok(code);
				effects.exit("wikiLinkAlias");
				effects.exit("wikiLinkData");
				effects.enter(marker);
				closeCount = 0;
				return closeSequence(code);
			}
			hasAliasChar = true;
			effects.consume(code);
			return inAlias;
		}

		function inAliasEscaped(code: WikiCode): WikiState | undefined {
			if (code === null || code < 0) return nok(code);
			hasAliasChar = true;
			effects.consume(code);
			return inAlias;
		}

		function closeSequence(code: WikiCode): WikiState | undefined {
			if (code !== CODE_CLOSE) return nok(code);
			effects.consume(code);
			closeCount += 1;
			if (closeCount < 2) return closeSequence;
			effects.exit(marker);
			effects.exit(outer);
			return ok;
		}
	};
}

const wikiLinkEscapeSyntax = {
	text: {
		[CODE_OPEN]: { tokenize: escapeAwareWikiLink(false) },
		[CODE_BANG]: { tokenize: escapeAwareWikiLink(true) },
	},
};

export const wikiLinkRules = {
	wikiLink: {
		deserialize: (node: MdWikiLink) => toSlate(node, false),
		serialize: (node: WikiSlateNode) => {
			const raw = wikiLinkNodeSource(node) || wikiLinkToMarkdown(node);
			const parsed = parseWikiLinkMarkdown(raw);
			return parsed
				? serializeWikiLinkNode(parsed)
				: { type: "text", value: raw };
		},
	},
	embed: {
		deserialize: (node: MdWikiLink) => toSlate(node, true),
	},
	wikiLinkDraft: {
		mark: true,
		serialize: (node: WikiLinkDraftText) => {
			const parsed = parseWikiLinkMarkdown(node.text);
			return parsed
				? serializeWikiLinkNode(parsed)
				: { type: "text", value: node.text };
		},
	},
};
