import { NodeApi, TextApi, type TNode } from "platejs";
import {
	createPlatePlugin,
	PlateLeaf,
	type PlateLeafProps,
	useEditorSelector,
	useFocused,
	useReadOnly,
} from "platejs/react";

export function noteTodos(node: TNode) {
	if (!TextApi.isText(node) || node.code || !node.text.includes("//TODO"))
		return [];
	const matches = [...node.text.matchAll(/(?<![:/])\/\/TODO[:：]/gu)];
	return matches.map(({ index }, i) => ({
		offset: index + 2,
		title: node.text
			.slice(index + 2, matches[i + 1]?.index)
			.split("\n", 1)[0]
			.trim(),
	}));
}

function TodoLeaf(props: PlateLeafProps) {
	const offset = Number(props.leaf.noteTodo);
	const focused = useFocused();
	const readOnly = useReadOnly();
	const inside = useEditorSelector(
		(editor) => {
			const point = editor.selection?.focus;
			return (
				!!point &&
				point.offset >= offset - 2 &&
				point.offset <= offset + 5 &&
				NodeApi.get(editor, point.path) === props.text
			);
		},
		[offset, props.text],
	);
	const editing = focused && !readOnly && inside;
	// Preserve Slate's text and caret positions even when punctuation is collapsed.
	if (props.leaf.todoSyntax) {
		return (
			<PlateLeaf
				{...props}
				className={
					editing ? "text-muted-foreground" : "text-[0px] tracking-normal"
				}
			/>
		);
	}
	return (
		<PlateLeaf
			{...props}
			attributes={{
				...props.attributes,
				"data-note-todo": String(props.leaf.noteTodo),
			}}
			className={
				editing
					? "bg-amber-400/30 font-semibold"
					: "mx-1 rounded bg-amber-400/25 px-1 py-px text-[0.8em] font-semibold text-amber-800 dark:text-amber-200"
			}
		/>
	);
}

export const NoteTodoPlugin = createPlatePlugin({
	key: "noteTodo",
	node: { isLeaf: true },
	decorate: ({ editor, entry: [node, path] }) => {
		const todos = noteTodos(node);
		if (!todos.length || editor.api.parent(path)?.[0].type === "code_line")
			return;
		return todos.flatMap(({ offset }) => {
			const part = (start: number, end: number, todoSyntax: boolean) => ({
				anchor: { path, offset: start },
				focus: { path, offset: end },
				noteTodo: offset,
				todoSyntax,
			});
			return [
				part(offset - 2, offset, true),
				part(offset, offset + 4, false),
				part(offset + 4, offset + 5, true),
			];
		});
	},
}).withComponent(TodoLeaf);
