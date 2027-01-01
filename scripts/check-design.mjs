// Inspect static Tailwind utilities in their JSX context. Leave runtime styles
// and visual contrast to the browser checks in the interface design guide.
import { globSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { parseSync, Visitor } from "vite";

const args = process.argv.slice(2);
const files = args.length
	? args
	: globSync(["src/**/*.tsx", "src/components/**/*.ts"]);
const menuItem =
	/^(?:DropdownMenu|ContextMenu|Select)(?:Primitive\.)?(?:Checkbox|Radio)?Item$/;
const palette =
	/(?:^|:)!?(?:bg|text|border|ring)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+\b/;
const tag = (el) => el.openingElement.name;
const rowRoles = new Set(["treeitem", "listitem", "row", "option"]);
const controls = new Set(["Button", "button", "Badge", "Input", "InputGroup"]);
const attr = (el, key) =>
	el.openingElement.attributes.find((a) => a.name?.name === key)?.value;
const children = (el) => el.children.filter((c) => c.type === "JSXElement");

// Filled favorite stars and positioned markers use color to encode their state or kind.
function usesIconPalette(el, parent, tokens) {
	if (!el || tag(el).name !== "button" || !attr(el, "aria-label")) return false;
	if (children(el).some((c) => tag(c).name === "Star"))
		return tokens
			.filter((t) => palette.test(t))
			.every((t) => /^text-amber-/.test(t));
	if (!parent?.absolute) return false;
	const hues = new Set(
		tokens
			.filter((t) => t.startsWith("border-") && palette.test(t))
			.map((t) => t.split("-")[1]),
	);
	return hues.size > 1;
}

let errors = 0;
let warnings = 0;

for (const file of files) {
	const path = relative(".", file).replaceAll("\\", "/");
	if (!/^src\/(?:.*\.tsx|components\/.*\.ts)$/.test(path)) continue;
	const source = readFileSync(path, "utf8");
	if (!/className|_ROW_|\bcva\(/.test(source)) continue;
	const { program, errors: syntaxErrors } = parseSync(path, source);
	if (syntaxErrors.length)
		throw new Error(`${path}: ${syntaxErrors[0].message}`);
	const parents = [];
	const constants = new Map();
	const reported = new Set();

	// Follow only class values, never test expressions, labels or function bodies.
	function classes(node, variants = false) {
		if (!node) return [];
		switch (node.type) {
			case "JSXExpressionContainer":
				return classes(node.expression);
			case "Literal":
				return typeof node.value === "string" ? [node] : [];
			case "Identifier":
				return constants.get(node.name) ?? [];
			case "TemplateLiteral":
				return node.quasis.map((q, i) => {
					// Drop fragments joined to dynamic utility names.
					let value = q.value.raw;
					if (i > 0) value = value.replace(/^\S+/, "");
					if (!q.tail) value = value.replace(/\S+$/, "");
					return { value, start: q.start };
				});
			case "ConditionalExpression":
				return [...classes(node.consequent), ...classes(node.alternate)];
			case "LogicalExpression":
				return classes(node.right);
			case "ArrayExpression":
				return node.elements.flatMap((el) => classes(el));
			case "CallExpression":
				if (["cn", "clsx", "twMerge", "cva"].includes(node.callee.name))
					return node.arguments.flatMap((arg) =>
						classes(arg, node.callee.name === "cva"),
					);
				return constants.get(node.callee.name) ?? [];
			case "ObjectExpression":
				// cn({ "bg-card": enabled }) uses keys, cva({ variants: ... }) uses values.
				return node.properties.flatMap((p) =>
					variants ? classes(p.value, true) : classes(p.key),
				);
			default:
				return [];
		}
	}

	function check(el, values, row = false) {
		const name = el ? source.slice(tag(el).start, tag(el).end) : "";
		const role = el && attr(el, "role")?.value;
		const tokens = values.flatMap((v) => v.value.split(/\s+/));
		const parent = parents.at(-1);
		const isMenu = menuItem.test(name);
		const isRow = row || rowRoles.has(role);
		const isHeader =
			["PaneHeader", "WindowHeader"].includes(name) ||
			role === "toolbar" ||
			(tokens.includes("h-9") && tokens.includes("shrink-0"));
		// An explicit contrasting background can make text-background intentional.
		const hasFill = tokens.some((t) =>
			/^(?:[\w-]+:)*!?bg-(?!transparent|popover|background|none|clip-)/.test(t),
		);
		const tooltip =
			!hasFill &&
			(name === "TooltipContent" ||
				name === "TooltipPrimitive.Content" ||
				parent?.tooltip);
		const hover = tokens.some((t) => /^hover:bg-(?!transparent)/.test(t));

		function report(level, rule, pattern, advice) {
			const token = tokens.find((t) => pattern.test(t));
			if (!token) return;
			const value = values.find((v) => v.value.split(/\s+/).includes(token));
			const key = `${rule}:${value.start}`;
			if (reported.has(key)) return;
			reported.add(key);
			const line = source.slice(0, value.start).split("\n").length;
			if (level === "error") errors++;
			else warnings++;
			console.error(`${path}:${line} ${level} ${rule} ${token} — ${advice}`);
		}
		if (isMenu)
			report(
				"error",
				"no-menu-icon-recolor",
				/(?:^|:)(?:focus|focus-visible|hover):\*\*:!?text-(?:[\w-]*foreground|primary|destructive|background|white|black|[a-z]+-\d+)\b/,
				"Set the item color and let logos keep their own colors.",
			);
		if (tooltip || name === "kbd")
			report(
				"error",
				"no-tooltip-background-text",
				tooltip
					? /(?:^|:)!?text-background(?:\/|!|$)/
					: /in-data-\[slot=tooltip-content\]:text-background\b/,
				"Use Kbd with the popover foreground for tooltip shortcuts.",
			);
		if (
			(isRow || isMenu || isHeader || controls.has(name) || role === "alert") &&
			!usesIconPalette(el, parent, tokens)
		)
			report(
				"warning",
				"prefer-semantic-colors",
				palette,
				"Prefer a semantic theme color for this control.",
			);
		if (isRow) {
			report(
				"warning",
				"prefer-flat-selection",
				/(?:^|:)(?:border-l-[248]|bg-sidebar-primary(?:\/\d+)?|bg-primary|bg-foreground)$/,
				"Use a flat selection tint and medium-weight text.",
			);
			report(
				"warning",
				"no-row-elevation",
				/(?:^|:)(?:shadow(?:-(?:xs|sm|md|lg|xl|2xl|raised|overlay))?|backdrop-blur(?!-none)(?:-\w+)?)$/,
				"Keep list rows flat. Reserve elevation for floating surfaces.",
			);
		}
		if (
			parent?.isRow &&
			tokens.includes("absolute") &&
			tokens.includes("left-0") &&
			tokens.some((t) => t.startsWith("bg-"))
		)
			report(
				"warning",
				"prefer-flat-selection",
				/^w-(?:px|0\.5|1)$/,
				"Use the row selection tint for the active row.",
			);
		if (name === "Search" && parent && parent.name !== "InputGroup") {
			const input = children(parent.el).find((c) =>
				["input", "Input"].includes(tag(c).name),
			);
			// A keyboard-driven listbox owns the search field and its surrounding frame.
			const group = parents.at(-2);
			const listSearch =
				input &&
				attr(input, "onKeyDown") &&
				group &&
				children(group.el).some((c) => attr(c, "role")?.value === "listbox");
			if (input && !listSearch)
				report(
					"warning",
					"prefer-input-group",
					/^absolute$/,
					"Use InputGroup and InputGroupAddon for a leading search icon.",
				);
		}
		if (isHeader && tokens.some((t) => /^border-[bt]$/.test(t)))
			report(
				"warning",
				"prefer-hairline-dividers",
				/^border-(?:sidebar-)?border(?:\/|$)/,
				"Use the hairline token for panel dividers.",
			);
		if (
			name === "Button" &&
			attr(el, "variant")?.value === "ghost" &&
			!parent?.hover &&
			!hover
		)
			report(
				"warning",
				"preserve-ghost-hover",
				/(?:^|:)hover:bg-transparent!?$/,
				"Keep a visible hover fill unless the surrounding row supplies it.",
			);
		return {
			el,
			name,
			isRow,
			tooltip,
			hover,
			absolute: tokens.includes("absolute"),
		};
	}

	new Visitor({
		VariableDeclarator(node) {
			const name = node.id.name;
			if (
				!name ||
				!(/^[A-Z_]+$/.test(name) || node.init?.callee?.name === "cva")
			)
				return;
			const values = classes(node.init);
			if (values.length) constants.set(name, values);
			if (/_ROW_(?:SELECTED_|CURSOR_)?STATE$/.test(name))
				check(null, values, true);
		},
		JSXElement(el) {
			parents.push(check(el, classes(attr(el, "className"))));
		},
		"JSXElement:exit"() {
			parents.pop();
		},
	}).visit(program);
}

if (!args.length || errors || warnings)
	console.log(`Design lint: ${errors} errors, ${warnings} warnings`);
if (errors) process.exitCode = 1;
