import { useEffect, useRef, useState } from "react";
import { useImeGuard } from "@/hooks/use-ime-guard";
import { cn } from "@/lib/core/utils";

type NoteNameInputProps = {
	initialName: string;
	ariaLabel: string;
	className?: string;
	onConfirm: (name: string) => void | Promise<void>;
	onCancel: () => void;
};

/**
 * Inline name field for a paper note. Focuses itself and selects the whole
 * initial name so a fresh "Untitled" note can be typed over in one go.
 */
export function NoteNameInput({
	initialName,
	ariaLabel,
	className,
	onConfirm,
	onCancel,
}: NoteNameInputProps) {
	const { isBlockedByIme, compositionProps } = useImeGuard();
	const [value, setValue] = useState(initialName);
	const inputRef = useRef<HTMLInputElement>(null);
	const settledRef = useRef(false);

	useEffect(() => {
		const el = inputRef.current;
		if (!el) return;
		el.focus();
		el.select();
	}, []);

	const cancel = () => {
		if (settledRef.current) return;
		settledRef.current = true;
		onCancel();
	};

	const commit = () => {
		if (settledRef.current) return;
		const name = (inputRef.current?.value ?? value).trim();
		if (!name || name === initialName) {
			cancel();
			return;
		}
		settledRef.current = true;
		// A rejected rename must leave the field usable, so reopen it.
		void Promise.resolve(onConfirm(name)).catch(() => {
			settledRef.current = false;
		});
	};

	return (
		<input
			ref={inputRef}
			type="text"
			value={value}
			aria-label={ariaLabel}
			// size=1 drops the default 20-character intrinsic width, so the field
			// never inflates (or gets clipped by) the tab / menu row hosting it.
			size={1}
			className={cn(
				"h-5 min-w-0 rounded-sm border border-ring bg-background px-1 text-sm outline-none",
				className,
			)}
			onChange={(event) => setValue(event.target.value)}
			onKeyDown={(event) => {
				event.stopPropagation();
				if (isBlockedByIme(event)) return;
				if (event.key === "Enter") {
					event.preventDefault();
					commit();
				} else if (event.key === "Escape") {
					event.preventDefault();
					cancel();
				}
			}}
			// Keep the tab strip and the menu from dragging / selecting / closing.
			onPointerDown={(event) => event.stopPropagation()}
			onPointerUp={(event) => event.stopPropagation()}
			onClick={(event) => event.stopPropagation()}
			onDoubleClick={(event) => event.stopPropagation()}
			onBlur={() => {
				// Let composition updates and the click that dismissed the menu
				// settle first. The field may already be unmounted by then, so read
				// the last rendered value rather than the detached node.
				requestAnimationFrame(() => commit());
			}}
			{...compositionProps}
		/>
	);
}
