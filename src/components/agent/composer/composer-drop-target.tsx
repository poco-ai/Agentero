/**
 * Composer drop capture: OS image files stay image attachments; in-app vault
 * path drags stay @ context chips. Must render inside PromptInput.
 */
import {
	forwardRef,
	type DragEvent as ReactDragEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { usePromptInputAttachments } from "@/components/agent/composer/prompt-input";
import {
	COMPOSER_IMAGE_MAX_FILES,
	imagePathsFromDataTransfer,
	readComposerImageFiles,
} from "@/lib/agent/prompt-image";
import {
	isPhysicalPointInRect,
	subscribeTauriFileDrop,
} from "@/lib/agent/tauri-file-drop";
import { normalizePath } from "@/lib/core/path";
import { notifyError } from "@/lib/platform/notify";
import {
	dataTransferLooksLikeImages,
	dataTransferLooksLikeVaultMove,
	dataTransferTypes,
	filesFromDataTransfer,
	hasImageExtension,
} from "@/lib/vault/file-accept";
import {
	clearVaultFileDragPaths,
	isVaultFileDragActive,
	isVaultFileDragRecent,
	VAULT_FILE_DRAG_TYPE,
	vaultFileDragPaths,
} from "@/lib/vault/vault-file-drag";

export const ComposerDropTarget = forwardRef<
	HTMLDivElement,
	{
		className?: string;
		children: ReactNode;
		onVaultPathDragOver: (e: ReactDragEvent) => void;
		onVaultPathDrop: (e: ReactDragEvent) => void;
	}
>(function ComposerDropTarget(
	{ className, children, onVaultPathDragOver, onVaultPathDrop },
	ref,
) {
	const { t } = useTranslation("agent");
	const attachments = usePromptInputAttachments();
	const addAttachments = attachments.add;
	const attachedCount = attachments.files.length;
	const localRef = useRef<HTMLDivElement | null>(null);
	// Keep the forwarded ref (PopoverAnchor) and our own hit-test node in sync.
	const setRefs = useCallback(
		(node: HTMLDivElement | null) => {
			localRef.current = node;
			if (typeof ref === "function") ref(node);
			else if (ref) ref.current = node;
		},
		[ref],
	);

	/**
	 * Native OS drops are window-wide; only the composer under the pointer may
	 * claim them. Hit-test this panel's own shell (and panel body) instead of
	 * the first `[data-composer-drop-shell]` in the document — the rail and
	 * every Zen slot mount their own composer.
	 */
	const overOwnPanel = useCallback(
		(position: Parameters<typeof isPhysicalPointInRect>[0]) => {
			const node = localRef.current;
			if (!node) return false;
			const shell = node.closest<HTMLElement>("[data-composer-drop-shell]");
			if (
				shell &&
				isPhysicalPointInRect(position, shell.getBoundingClientRect())
			)
				return true;
			const panel = node.closest<HTMLElement>("[data-agent-panel]");
			return Boolean(
				panel && isPhysicalPointInRect(position, panel.getBoundingClientRect()),
			);
		},
		[],
	);

	const attachFromPaths = useCallback(
		(paths: string[]) => {
			const imagePaths = paths.filter((path) => hasImageExtension(path));
			if (!imagePaths.length) return false;
			const remaining = Math.max(0, COMPOSER_IMAGE_MAX_FILES - attachedCount);
			void readComposerImageFiles(imagePaths, remaining)
				.then((resolved) => {
					if (resolved.length > 0) {
						addAttachments(resolved);
						return;
					}
					notifyError(t("composer.imageAcceptError"));
				})
				.catch((error) => {
					notifyError(
						error instanceof Error
							? error.message
							: t("composer.imagePickFailed"),
					);
				});
			return true;
		},
		[addAttachments, attachedCount, t],
	);

	useEffect(() => {
		return subscribeTauriFileDrop((payload) => {
			if (payload.type !== "drop") return;
			if (isVaultFileDragRecent()) {
				// macOS wry can swallow DOM `drop` for internal multi-select drags
				// and only emit the native drop after `dragend`. Claim retained
				// session paths once (and only when the native payload matches) so
				// they attach without double-firing or stealing unrelated OS drops.
				const dragged = vaultFileDragPaths();
				if (dragged && dragged.length > 0 && overOwnPanel(payload.position)) {
					const draggedSet = new Set(dragged.map((p) => normalizePath(p)));
					const overlaps =
						payload.paths.length === 0 ||
						payload.paths.some((p) => draggedSet.has(normalizePath(p)));
					if (overlaps) {
						clearVaultFileDragPaths();
						const joined = dragged.join("\n");
						const fakeDt = {
							types: [VAULT_FILE_DRAG_TYPE, "text/plain"],
							getData: (type: string) =>
								type === VAULT_FILE_DRAG_TYPE || type === "text/plain"
									? joined
									: "",
						} as unknown as DataTransfer;
						onVaultPathDrop({
							dataTransfer: fakeDt,
							preventDefault: () => {},
							stopPropagation: () => {},
						} as unknown as ReactDragEvent);
					}
				}
				return;
			}
			const imagePaths = payload.paths.filter((path) =>
				hasImageExtension(path),
			);
			if (!imagePaths.length) return;
			if (!overOwnPanel(payload.position)) return;
			attachFromPaths(imagePaths);
		});
	}, [attachFromPaths, onVaultPathDrop, overOwnPanel]);

	const onDropCapture = (event: ReactDragEvent) => {
		const dt =
			(event.nativeEvent as DragEvent | undefined)?.dataTransfer ??
			event.dataTransfer;
		const hasFiles = dataTransferTypes(dt).includes("Files");
		if (
			dataTransferLooksLikeVaultMove(dt) ||
			isVaultFileDragActive() ||
			(isVaultFileDragRecent() &&
				!hasFiles &&
				Boolean(vaultFileDragPaths()?.length))
		) {
			onVaultPathDrop(event);
			return;
		}
		const imagePaths = imagePathsFromDataTransfer(dt);
		if (dataTransferLooksLikeImages(dt) || imagePaths.length > 0) {
			const files = filesFromDataTransfer(dt);
			if (files.length > 0) {
				event.preventDefault();
				event.stopPropagation();
				addAttachments(files);
				return;
			}
			if (imagePaths.length > 0) {
				event.preventDefault();
				event.stopPropagation();
				attachFromPaths(imagePaths);
			}
			return;
		}
		onVaultPathDrop(event);
	};

	return (
		<div
			ref={setRefs}
			className={className}
			onDragOverCapture={onVaultPathDragOver}
			onDropCapture={onDropCapture}
		>
			{children}
		</div>
	);
});
