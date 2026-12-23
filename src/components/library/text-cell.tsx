/**
 * Inline-editable Text Cell for paper properties and remarks.
 *
 * Click opens an input seeded with the current value; Enter / blur commits,
 * Escape reverts. A blank value clears the assignment. The commit is skipped
 * when nothing changed so a plain click never bumps `updated_at`.
 */
import { Pencil } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EDITABLE_CELL } from "@/components/library/cell-styles";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";

type TextCellProps = {
	label: string;
	singleLinePaste?: boolean;
	disabled?: boolean;
	onCommit: (next: string | null, original: string) => Promise<unknown>;
	value: string | undefined;
	className?: string;
};

export function TextCell({
	label,
	onCommit,
	value,
	className,
	singleLinePaste,
	disabled,
}: TextCellProps) {
	const { t } = useTranslation("sidebar");
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(value ?? "");
	const inputRef = useRef<HTMLInputElement>(null);
	/** Guards the blur that fires when the popover-less input unmounts. */
	const committedRef = useRef(false);

	// Keep the value from edit start even if a catalog refresh updates the row.
	const original = useRef("");

	useEffect(() => {
		if (editing) inputRef.current?.select();
	}, [editing]);

	const startEditing = () => {
		committedRef.current = false;
		original.current = value ?? "";
		setDraft(value ?? "");
		setEditing(true);
	};

	const commit = async () => {
		if (committedRef.current) return;
		committedRef.current = true;
		setEditing(false);
		const next = draft.trim();
		if (next === original.current.trim()) return;
		await onCommit(next || null, original.current);
	};

	const cancel = () => {
		committedRef.current = true;
		setDraft(value ?? "");
		setEditing(false);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		e.stopPropagation();
		if (e.key === "Enter") {
			e.preventDefault();
			void commit();
		} else if (e.key === "Escape") {
			e.preventDefault();
			cancel();
		}
	};

	if (editing) {
		return (
			<input
				ref={inputRef}
				type="text"
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
				onPaste={(event) => {
					if (
						singleLinePaste &&
						/[\r\n]/.test(event.clipboardData.getData("text"))
					) {
						event.preventDefault();
						notifyError(t("papersLibrary.remark_multiline"));
					}
				}}
				onKeyDown={onKeyDown}
				onBlur={() => void commit()}
				onClick={(e) => e.stopPropagation()}
				onDoubleClick={(e) => e.stopPropagation()}
				className="w-full min-w-0 rounded-sm border border-ring bg-transparent px-1.5 py-0.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
				aria-label={label}
			/>
		);
	}

	return (
		<button
			disabled={disabled}
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				startEditing();
			}}
			onDoubleClick={(e) => e.stopPropagation()}
			title={value || t("papersLibrary.customProperties.editTextValue")}
			aria-label={label}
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
