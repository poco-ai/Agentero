"use client";

// Application form and attachment lifecycle composed from upstream Input Group.
// Keep ACP and native capabilities outside UI primitives.

import type { ChatStatus, FileUIPart } from "ai";
import { ArrowUp, Square, X } from "lucide-react";
import { nanoid } from "nanoid";
import type {
	ChangeEventHandler,
	ClipboardEventHandler,
	ComponentProps,
	FormEvent,
	FormEventHandler,
	HTMLAttributes,
	KeyboardEventHandler,
	ReactNode,
	RefObject,
} from "react";
import {
	Children,
	createContext,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupTextarea,
} from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useImeGuard } from "@/hooks/use-ime-guard";
import { readBlobAsDataUrl } from "@/lib/agent/prompt-image";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";
import {
	dataTransferLooksLikeOsFiles,
	fileMatchesAccept,
	filesFromDataTransfer,
	isImageMimeOrUti,
} from "@/lib/vault/file-accept";
import { imageMimeFromPath } from "@/lib/vault/path-kinds";

// ============================================================================
// Component Context & Hooks
// ============================================================================

type LocalAttachment = FileUIPart & { id: string; source: Blob };

export interface AttachmentsContext {
	/** The marker bridge needs IDs for pending picks, including before insertion. */
	allFileIds: readonly string[];
	/** Only the current draft can preview or submit the selected bytes. */
	files: (FileUIPart & { id: string })[];
	add: (
		files: File[] | FileList,
		preferredIds?: readonly (string | undefined)[],
	) => void;
	remove: (id: string) => void;
	clear: () => void;
	openFileDialog: () => void;
	fileInputRef: RefObject<HTMLInputElement | null>;
	/** When false, paste/drop/dialog no-ops (agent lacks image prompt capability). */
	enabled: boolean;
}

const LocalAttachmentsContext = createContext<AttachmentsContext | null>(null);

export const useOptionalPromptInputAttachments = () =>
	useContext(LocalAttachmentsContext);

export const usePromptInputAttachments = () => {
	const context = useContext(LocalAttachmentsContext);
	if (!context) {
		throw new Error(
			"usePromptInputAttachments must be used within a PromptInput",
		);
	}
	return context;
};

// ============================================================================
// PromptInput
// ============================================================================

export interface PromptInputMessage {
	text: string;
	files: (FileUIPart & { id?: string })[];
}

export type PromptInputProps = Omit<
	HTMLAttributes<HTMLFormElement>,
	"onSubmit" | "onError"
> & {
	// e.g., "image/*" or leave undefined for any
	accept?: string;
	multiple?: boolean;
	// When true, accepts drops anywhere on document. Default false (opt-in).
	globalDrop?: boolean;
	// Render a hidden input with given name and keep it in sync for native form posts. Default false.
	syncHiddenInput?: boolean;
	// Minimal constraints
	maxFiles?: number;
	// bytes
	maxFileSize?: number;
	/**
	 * When false, file paste / drop / open dialog are disabled. Default true.
	 */
	attachmentsEnabled?: boolean;
	/**
	 * Optional ordered subset of attachment IDs to include on submit (and clear
	 * afterwards). Preserves attachments belonging to other sessions' drafts.
	 */
	submitFileIds?: readonly string[];
	/** Reject a late picker result or read if the owner of the form changed. */
	draftKey?: string;
	/** Class applied to the inner InputGroup. */
	inputGroupClassName?: string;
	onError?: (err: {
		code: "max_files" | "max_file_size" | "accept";
		message: string;
	}) => void;
	onSubmit: (
		message: PromptInputMessage,
		event: FormEvent<HTMLFormElement>,
	) => void | Promise<void>;
};

export const PromptInput = ({
	className,
	accept,
	multiple,
	globalDrop,
	syncHiddenInput,
	maxFiles,
	maxFileSize,
	attachmentsEnabled = true,
	submitFileIds,
	draftKey,
	inputGroupClassName,
	onError,
	onSubmit,
	children,
	...props
}: PromptInputProps) => {
	const { t } = useTranslation(["aiElements", "agent"]);

	// Refs
	const inputRef = useRef<HTMLInputElement | null>(null);
	const formRef = useRef<HTMLFormElement | null>(null);

	// ----- Local attachments
	const [items, setItems] = useState<LocalAttachment[]>([]);

	const selectedFiles = useMemo(
		() =>
			submitFileIds
				? submitFileIds
						.map((id) => items.find((item) => item.id === id))
						.filter((item): item is LocalAttachment => Boolean(item))
				: items,
		[items, submitFileIds],
	);
	const activeDraft = useRef(draftKey);
	const reading = useRef<symbol | null>(null);
	useLayoutEffect(() => {
		activeDraft.current = draftKey;
		reading.current = null;
	}, [draftKey]);

	// Keep changes synchronous across overlapping picks, drops and async submits.
	// Allocate/release object URLs outside React's replayable state updaters.
	const filesRef = useRef(items);
	const updateFiles = useCallback((files: LocalAttachment[]) => {
		filesRef.current = files;
		setItems(files);
	}, []);

	const openFileDialog = useCallback(() => {
		if (!attachmentsEnabled) return;
		inputRef.current?.click();
	}, [attachmentsEnabled]);

	const matchesAccept = useCallback(
		(f: File) => fileMatchesAccept(f, accept),
		[accept],
	);

	const add = useCallback(
		(
			fileList: File[] | FileList,
			preferredIds?: readonly (string | undefined)[],
		) => {
			if (
				!attachmentsEnabled ||
				!formRef.current ||
				activeDraft.current !== draftKey
			)
				return;
			const incoming = [...fileList].map((file, index) => ({
				file,
				preferredId: preferredIds?.[index]?.trim() || undefined,
			}));
			const accepted = incoming.filter(({ file }) => matchesAccept(file));
			if (incoming.length && accepted.length === 0) {
				onError?.({
					code: "accept",
					message: t("promptInput.error.accept"),
				});
				return;
			}
			const withinSize = (f: File) =>
				maxFileSize ? f.size <= maxFileSize : true;
			const sized = accepted.filter(({ file }) => withinSize(file));
			if (accepted.length > 0 && sized.length === 0) {
				onError?.({
					code: "max_file_size",
					message: t("promptInput.error.maxFileSize"),
				});
				return;
			}

			const current = filesRef.current;
			// Other drafts keep their images without using this draft's quota.
			// Count additional picks that haven't reached a render yet.
			const used = current.filter(
				(file) => selectedFiles.includes(file) || !items.includes(file),
			).length;
			const capacity =
				typeof maxFiles === "number"
					? Math.max(0, maxFiles - used)
					: sized.length;
			if (sized.length > capacity) {
				onError?.({
					code: "max_files",
					message: t("promptInput.error.maxFiles"),
				});
			}
			const usedIds = new Set(current.map((item) => item.id));
			const next = sized.slice(0, capacity).map(({ file, preferredId }) => {
				const id =
					preferredId && !usedIds.has(preferredId) ? preferredId : nanoid();
				usedIds.add(id);
				// WebKit can provide a platform type identifier or no MIME type.
				const inferred =
					!file.type ||
					(isImageMimeOrUti(file.type) && !file.type.startsWith("image/"))
						? imageMimeFromPath(file.name)
						: undefined;
				const source = inferred?.startsWith("image/")
					? file.slice(0, file.size, inferred)
					: file;
				return {
					filename: file.name,
					id,
					mediaType: source.type,
					source,
					type: "file" as const,
					url: URL.createObjectURL(source),
				};
			});
			if (next.length) updateFiles([...current, ...next]);
		},
		[
			attachmentsEnabled,
			draftKey,
			items,
			selectedFiles,
			matchesAccept,
			maxFiles,
			maxFileSize,
			onError,
			t,
			updateFiles,
		],
	);

	const removeFiles = useCallback(
		(ids?: ReadonlySet<string>) => {
			const current = filesRef.current;
			const remaining = current.filter((file) => {
				if (ids && !ids.has(file.id)) return true;
				URL.revokeObjectURL(file.url);
				return false;
			});
			if (remaining.length !== current.length) updateFiles(remaining);
		},
		[updateFiles],
	);

	const remove = useCallback(
		(id: string) => removeFiles(new Set([id])),
		[removeFiles],
	);

	const clearAttachments = useCallback(() => removeFiles(), [removeFiles]);

	// Drop pending chips when capability turns off mid-session.
	useEffect(() => {
		if (!attachmentsEnabled && items.length > 0) {
			clearAttachments();
		}
	}, [attachmentsEnabled, items.length, clearAttachments]);

	// Note: File input cannot be programmatically set for security reasons
	// The syncHiddenInput prop is no longer functional
	useEffect(() => {
		if (syncHiddenInput && inputRef.current && items.length === 0) {
			inputRef.current.value = "";
		}
	}, [items, syncHiddenInput]);

	// Attach drop handlers on nearest form and document (opt-in)
	useEffect(() => {
		const form = formRef.current;
		if (!form || !attachmentsEnabled) {
			return;
		}
		if (globalDrop) {
			// when global drop is on, let the document-level handler own drops
			return;
		}

		const onDragOver = (e: DragEvent) => {
			if (dataTransferLooksLikeOsFiles(e.dataTransfer)) {
				e.preventDefault();
			}
		};
		const onDrop = (e: DragEvent) => {
			if (dataTransferLooksLikeOsFiles(e.dataTransfer)) {
				e.preventDefault();
			}
			const dropped = filesFromDataTransfer(e.dataTransfer);
			if (dropped.length > 0) {
				add(dropped);
			}
		};
		form.addEventListener("dragover", onDragOver);
		form.addEventListener("drop", onDrop);
		return () => {
			form.removeEventListener("dragover", onDragOver);
			form.removeEventListener("drop", onDrop);
		};
	}, [add, globalDrop, attachmentsEnabled]);

	useEffect(() => {
		if (!globalDrop || !attachmentsEnabled) {
			return;
		}

		const onDragOver = (e: DragEvent) => {
			if (dataTransferLooksLikeOsFiles(e.dataTransfer)) {
				e.preventDefault();
			}
		};
		const onDrop = (e: DragEvent) => {
			if (dataTransferLooksLikeOsFiles(e.dataTransfer)) {
				e.preventDefault();
			}
			const dropped = filesFromDataTransfer(e.dataTransfer);
			if (dropped.length > 0) {
				add(dropped);
			}
		};
		document.addEventListener("dragover", onDragOver);
		document.addEventListener("drop", onDrop);
		return () => {
			document.removeEventListener("dragover", onDragOver);
			document.removeEventListener("drop", onDrop);
		};
	}, [add, globalDrop, attachmentsEnabled]);

	useEffect(() => {
		return () => {
			// StrictMode remounts effects after handoff images have been seeded.
			// The form ref is restored in the same turn on a simulated unmount.
			queueMicrotask(() => {
				if (formRef.current) return;
				for (const file of filesRef.current) URL.revokeObjectURL(file.url);
				filesRef.current = [];
			});
		};
	}, []);

	const handleChange: ChangeEventHandler<HTMLInputElement> = useCallback(
		(event) => {
			if (event.currentTarget.files) {
				add(event.currentTarget.files);
			}
			// Reset input value to allow selecting files that were previously removed
			event.currentTarget.value = "";
		},
		[add],
	);

	const attachmentsCtx = useMemo<AttachmentsContext>(
		() => ({
			add,
			clear: clearAttachments,
			enabled: attachmentsEnabled,
			fileInputRef: inputRef,
			allFileIds: items.map((item) => item.id),
			files: selectedFiles.map(({ source: _source, ...item }) => item),
			openFileDialog,
			remove,
		}),
		[
			items,
			selectedFiles,
			add,
			remove,
			clearAttachments,
			openFileDialog,
			attachmentsEnabled,
		],
	);

	const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
		async (event) => {
			event.preventDefault();
			if (reading.current) return;
			const form = event.currentTarget;
			const formData = new FormData(form);
			const text = (formData.get("message") as string) || "";

			// Reset form immediately after capturing text to avoid race condition
			// where user input during async blob conversion would be lost
			form.reset();

			// Two quick Enter presses must not enqueue the same image twice.
			const attempt = Symbol();
			reading.current = attempt;
			let convertedFiles: PromptInputMessage["files"];
			try {
				// Read the original bytes, independent of the preview URL's lifetime.
				convertedFiles = await Promise.all(
					selectedFiles.map(async ({ source, ...item }) => ({
						...item,
						url: await readBlobAsDataUrl(source),
					})),
				);
				// Removing an image or leaving the draft cancels the pending read.
				if (
					reading.current !== attempt ||
					formRef.current !== form ||
					selectedFiles.some((file) => !filesRef.current.includes(file))
				)
					return;
			} catch {
				if (formRef.current === form && reading.current === attempt)
					notifyError(t("agent:composer.attachmentReadFailed"));
				return;
			} finally {
				if (reading.current === attempt) reading.current = null;
			}

			try {
				await onSubmit({ files: convertedFiles, text }, event);
				// A new draft may already have attachments, including files with
				// the same name. Only release the IDs in this submission.
				if (selectedFiles.length)
					removeFiles(new Set(selectedFiles.map((item) => item.id)));
			} catch {
				// Keep attachments for retry when the caller rejects a submission.
			}
		},
		[onSubmit, removeFiles, selectedFiles, t],
	);

	// Provide LocalAttachmentsContext so children get validated add function
	return (
		<LocalAttachmentsContext.Provider value={attachmentsCtx}>
			<input
				accept={accept}
				aria-label={t("promptInput.uploadFiles")}
				className="hidden"
				multiple={multiple}
				onChange={handleChange}
				ref={inputRef}
				title={t("promptInput.uploadFiles")}
				type="file"
			/>
			<form
				className={cn("w-full", className)}
				onSubmit={handleSubmit}
				ref={formRef}
				{...props}
			>
				<InputGroup className={cn("overflow-hidden", inputGroupClassName)}>
					{children}
				</InputGroup>
			</form>
		</LocalAttachmentsContext.Provider>
	);
};

export type PromptInputBodyProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputBody = ({
	className,
	...props
}: PromptInputBodyProps) => (
	<div className={cn("contents", className)} {...props} />
);

export type PromptInputTextareaProps = ComponentProps<
	typeof InputGroupTextarea
>;

export const PromptInputTextarea = ({
	onChange,
	onKeyDown,
	className,
	placeholder,
	...props
}: PromptInputTextareaProps) => {
	const { t } = useTranslation("aiElements");
	const attachments = usePromptInputAttachments();
	// IME: compositionend can fire before the confirming Enter (see useImeGuard).
	const { isBlockedByIme, compositionProps } = useImeGuard();

	const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = useCallback(
		(e) => {
			// Block Enter submit before external handlers (e.g. mention menus)
			// so they do not select/submit while IME is confirming a candidate.
			if (e.key === "Enter" && isBlockedByIme(e)) {
				return;
			}

			// Call the external onKeyDown handler first
			onKeyDown?.(e);

			// If the external handler prevented default, don't run internal logic
			if (e.defaultPrevented) {
				return;
			}

			if (e.key === "Enter") {
				if (e.shiftKey) {
					return;
				}
				e.preventDefault();

				// Check if the submit button is disabled before submitting
				const { form } = e.currentTarget;
				const submitButton = form?.querySelector(
					'button[type="submit"]',
				) as HTMLButtonElement | null;
				if (submitButton?.disabled) {
					return;
				}

				form?.requestSubmit();
			}

			// Remove last attachment when Backspace is pressed and textarea is empty
			if (
				e.key === "Backspace" &&
				e.currentTarget.value === "" &&
				attachments.files.length > 0
			) {
				e.preventDefault();
				const lastAttachment = attachments.files.at(-1);
				if (lastAttachment) {
					attachments.remove(lastAttachment.id);
				}
			}
		},
		[onKeyDown, isBlockedByIme, attachments],
	);

	const handlePaste: ClipboardEventHandler<HTMLTextAreaElement> = useCallback(
		(event) => {
			if (!attachments.enabled) {
				return;
			}
			const items = event.clipboardData?.items;

			if (!items) {
				return;
			}

			const files: File[] = [];

			for (const item of items) {
				if (item.kind === "file") {
					const file = item.getAsFile();
					if (file) {
						files.push(file);
					}
				}
			}

			if (files.length > 0) {
				event.preventDefault();
				attachments.add(files);
			}
		},
		[attachments],
	);

	return (
		<InputGroupTextarea
			className={cn("field-sizing-content max-h-48 min-h-16", className)}
			name="message"
			{...compositionProps}
			onKeyDown={handleKeyDown}
			onPaste={handlePaste}
			placeholder={placeholder ?? t("promptInput.placeholder")}
			{...props}
			onChange={onChange}
		/>
	);
};

export type PromptInputFooterProps = Omit<
	ComponentProps<typeof InputGroupAddon>,
	"align"
>;

export const PromptInputFooter = ({
	className,
	...props
}: PromptInputFooterProps) => (
	<InputGroupAddon
		align="block-end"
		className={cn(
			// Wrap on narrow sidebars so tools never sit under the submit (↵) control.
			"flex flex-wrap items-center justify-between gap-1",
			className,
		)}
		{...props}
	/>
);

export type PromptInputToolsProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTools = ({
	className,
	...props
}: PromptInputToolsProps) => (
	<div
		className={cn(
			"flex min-w-0 flex-1 flex-wrap items-center gap-1",
			className,
		)}
		{...props}
	/>
);

export type PromptInputButtonTooltip =
	| string
	| {
			content: ReactNode;
			shortcut?: string;
			side?: ComponentProps<typeof TooltipContent>["side"];
	  };

export type PromptInputButtonProps = ComponentProps<typeof InputGroupButton> & {
	tooltip?: PromptInputButtonTooltip;
};

export const PromptInputButton = ({
	variant = "ghost",
	className,
	size,
	tooltip,
	...props
}: PromptInputButtonProps) => {
	const newSize =
		size ?? (Children.count(props.children) > 1 ? "sm" : "icon-sm");

	const button = (
		<InputGroupButton
			className={cn(className)}
			size={newSize}
			type="button"
			variant={variant}
			{...props}
		/>
	);

	if (!tooltip) {
		return button;
	}

	const tooltipContent =
		typeof tooltip === "string" ? tooltip : tooltip.content;
	const shortcut = typeof tooltip === "string" ? undefined : tooltip.shortcut;
	const side = typeof tooltip === "string" ? "top" : (tooltip.side ?? "top");

	return (
		<Tooltip>
			<TooltipTrigger asChild>{button}</TooltipTrigger>
			<TooltipContent side={side}>
				{tooltipContent}
				{shortcut && (
					<span className="ml-2 text-muted-foreground">{shortcut}</span>
				)}
			</TooltipContent>
		</Tooltip>
	);
};

export type PromptInputSubmitProps = ComponentProps<typeof InputGroupButton> & {
	status?: ChatStatus;
	onStop?: () => void;
};

export const PromptInputSubmit = ({
	className,
	variant = "default",
	size = "icon-sm",
	status,
	onStop,
	onClick,
	children,
	...props
}: PromptInputSubmitProps) => {
	const { t } = useTranslation("aiElements");
	const isGenerating = status === "submitted" || status === "streaming";
	const canStop = isGenerating && Boolean(onStop);

	let Icon = <ArrowUp className="size-3.5" />;

	if (status === "submitted") {
		Icon = <Spinner />;
	} else if (status === "streaming") {
		Icon = <Square className="size-3.5" />;
	} else if (status === "error") {
		Icon = <X className="size-3.5" />;
	}

	const handleClick = useCallback(
		(e: React.MouseEvent<HTMLButtonElement>) => {
			if (canStop && onStop) {
				e.preventDefault();
				onStop();
				return;
			}
			onClick?.(e);
		},
		[canStop, onStop, onClick],
	);

	return (
		<InputGroupButton
			aria-label={canStop ? t("promptInput.stop") : t("promptInput.submit")}
			className={cn(className)}
			onClick={handleClick}
			size={size}
			type={canStop ? "button" : "submit"}
			variant={variant}
			{...props}
		>
			{children ?? Icon}
		</InputGroupButton>
	);
};
