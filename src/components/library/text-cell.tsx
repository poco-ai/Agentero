/**
 * Inline-editable Text Cell for paper properties and remarks.
 *
 * Blur saves. Enter ends single-line edits, Ctrl/Cmd+Enter ends multiline edits.
 * Escape reverts. A blank value clears the assignment. The commit is skipped
 * when nothing changed so a plain click never bumps `updated_at`.
 */
import { Pencil } from "lucide-react";
import {
	type ClipboardEvent,
	type FocusEvent,
	type KeyboardEvent,
	useEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { EDITABLE_CELL } from "@/components/library/cell-styles";
import { cn } from "@/lib/core/utils";
import {
	type CustomProperty,
	setPaperCustomProperty,
} from "@/lib/paper/custom-properties-store";
import { setLibraryPaperRemark } from "@/lib/paper/library-store";
import { notifyError } from "@/lib/platform/notify";

type TextCellProps = {
	paperPath: string;
	/** null denotes the built-in remark from Extra. */
	property: CustomProperty | null;
	disabled?: boolean;
	value: string | undefined;
	className?: string;
};

type EditorElement = HTMLInputElement | HTMLTextAreaElement;

/** The table and card share one edit session. Only blur writes to the catalog. */
export function TextCellEditor({
	paperPath,
	property,
	value,
	multiline = false,
	onClose,
}: TextCellProps & { multiline?: boolean; onClose: () => void }) {
	const { t } = useTranslation("sidebar");
	const [original] = useState(value ?? "");
	// A single-line input would silently strip newlines from existing notes.
	const useTextarea = property && (multiline || /[\r\n]/.test(original));
	const cancel = useRef(false);
	const input = useRef<EditorElement | null>(null);
	useEffect(() => {
		input.current?.focus();
		input.current?.select();
	}, []);
	const props = {
		"aria-label": property?.name ?? t("papersLibrary.colRemark"),
		defaultValue: original,
		ref: (node: EditorElement | null) => {
			input.current = node;
		},
		onBlur: (e: FocusEvent<EditorElement>) => {
			const next = e.currentTarget.value.replace(/\r\n?/g, "\n").trim();
			onClose();
			if (cancel.current || next === original.replace(/\r\n?/g, "\n").trim())
				return;
			if (property)
				void setPaperCustomProperty(paperPath, property.id, next || null);
			else void setLibraryPaperRemark(paperPath, next || null, original);
		},
		onKeyDown: (e: KeyboardEvent<EditorElement>) => {
			e.stopPropagation();
			if (e.nativeEvent.isComposing) return;
			if (e.key === "Escape") cancel.current = true;
			else if (e.key !== "Enter" || (useTextarea && !e.ctrlKey && !e.metaKey))
				return;
			e.preventDefault();
			e.currentTarget.blur();
		},
		onPaste: (event: ClipboardEvent<EditorElement>) => {
			if (!property && /[\r\n]/.test(event.clipboardData.getData("text"))) {
				event.preventDefault();
				notifyError(t("papersLibrary.remark_multiline"));
			}
		},
		onClick: (e: React.MouseEvent) => e.stopPropagation(),
		onDoubleClick: (e: React.MouseEvent) => e.stopPropagation(),
		className: cn(
			"w-full min-w-0 rounded-sm border border-ring bg-transparent px-1.5 py-0.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring",
			multiline && "agentero-scroll block h-full resize-none",
		),
	};
	return useTextarea ? (
		<textarea {...props} />
	) : (
		<input type="text" {...props} />
	);
}

export function TextCell(props: TextCellProps) {
	const { property, value, className, disabled } = props;
	const { t } = useTranslation("sidebar");
	const [editing, setEditing] = useState(false);
	if (editing)
		return <TextCellEditor {...props} onClose={() => setEditing(false)} />;

	return (
		<button
			disabled={disabled}
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				setEditing(true);
			}}
			onDoubleClick={(e) => e.stopPropagation()}
			title={value || t("papersLibrary.customProperties.editTextValue")}
			aria-label={property?.name ?? t("papersLibrary.colRemark")}
			className={cn(
				EDITABLE_CELL,
				"group/text cursor-text text-left",
				className,
			)}
		>
			{value ? (
				<span className="truncate text-foreground">{value}</span>
			) : (
				<span className="text-muted-foreground/50 italic">-</span>
			)}
			<Pencil className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/text:opacity-100" />
		</button>
	);
}
