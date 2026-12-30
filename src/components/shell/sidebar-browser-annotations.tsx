import { MessageSquarePlus, MousePointer2 } from "lucide-react";
import {
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { addSelectionToChat } from "@/components/selection/add-selection-to-chat";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { commands } from "@/generated/bindings";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import type { PromptImage } from "@/lib/agent/api";
import type { SelectionRecipient } from "@/lib/agent/selection-store";
import { addBrowserVisualDraftForRecipient } from "@/lib/agent/visual-context-store";
import { errorText } from "@/lib/core/error";
import { callCommandResult, fireCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import {
	type BrowserCapture,
	cropBrowserAnnotation,
	normalizeBrowserCapture,
} from "@/lib/web-view/browser-annotation";
import { chatInputRecipient } from "@/lib/workspace/agent/chat-input-surface";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";

const elementTypes = [
	"heading",
	"paragraph",
	"figure",
	"image",
	"table",
	"formula",
	"code",
	"list",
	"link",
	"button",
	"media",
	"frame",
	"element",
	"text",
	"region",
] as const;

type AnnotationPreview = {
	capture: BrowserCapture;
	image: PromptImage;
	recipient: SelectionRecipient;
};

export function SidebarBrowserAnnotations({
	viewId,
	disabled,
	active,
	container,
	prepare,
	onPreviewChange,
}: {
	viewId: string;
	disabled: boolean;
	active: boolean;
	container: RefObject<HTMLDivElement | null>;
	prepare: () => Promise<void>;
	onPreviewChange: (src: string | null) => void;
}) {
	const { t } = useTranslation(["app", "common"]);
	const [picking, setPicking] = useState(false);
	const [preview, setPreview] = useState<AnnotationPreview | null>(null);
	const operation = useRef(0);
	const close = useCallback(() => {
		operation.current += 1;
		setPicking(false);
		setPreview(null);
		onPreviewChange(null);
		void fireCommand(
			() =>
				commands.sidebarBrowserAnnotationCommand(viewId, { kind: "cancel" }),
			"cancel browser annotation",
		);
	}, [onPreviewChange, viewId]);
	useOverlayRegistration(
		`browser-annotation-${viewId}`,
		picking || preview !== null,
		close,
		{ modal: false },
	);
	useEffect(() => {
		if (!picking && !preview) return;
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			close();
		};
		window.addEventListener("keydown", onEscape, true);
		return () => window.removeEventListener("keydown", onEscape, true);
	}, [picking, preview, close]);
	useEffect(() => {
		if (!active) close();
	}, [active, close]);
	useEffect(
		() => () => {
			operation.current += 1;
			onPreviewChange(null);
			void fireCommand(
				() =>
					commands.sidebarBrowserAnnotationCommand(viewId, { kind: "cancel" }),
				"cancel browser annotation",
			);
		},
		[onPreviewChange, viewId],
	);
	const start = async () => {
		if (picking) return;
		const id = ++operation.current;
		const recipient = chatInputRecipient();
		setPicking(true);
		try {
			await prepare();
			if (id !== operation.current) return;
			const theme = getComputedStyle(document.documentElement);
			const response = await callCommandResult(() =>
				commands.sidebarBrowserAnnotationCommand(viewId, {
					kind: "start",
					ui: {
						primary: theme.getPropertyValue("--primary").trim(),
						primaryForeground: theme
							.getPropertyValue("--primary-foreground")
							.trim(),
						types: Object.fromEntries(
							elementTypes.map((type) => [
								type,
								t(`sidebarBrowser.elementTypes.${type}`),
							]),
						),
					},
				}),
			);
			if (id !== operation.current) return;
			if (response.status === "error") throw new Error(response.error.message);
			if (!response.data) return;
			const capture = normalizeBrowserCapture(response.data);
			const image = await cropBrowserAnnotation(
				capture.image,
				capture.viewport,
				capture.rect,
			);
			const backdrop = new Image();
			backdrop.src = `data:${capture.image.mimeType};base64,${capture.image.data}`;
			await backdrop.decode();
			if (id !== operation.current) return;
			setPreview({ capture, image, recipient });
			onPreviewChange(backdrop.src);
		} catch (error) {
			if (id === operation.current)
				notifyError(t("sidebarBrowser.annotationFailed"), {
					description: errorText(error),
				});
		} finally {
			if (id === operation.current) setPicking(false);
		}
	};
	const add = (comment: string, withImage: boolean) => {
		if (!preview) return;
		const { capture, image, recipient } = preview;
		const currentRecipient = chatInputRecipient();
		if (
			currentRecipient.scopeId !== recipient.scopeId ||
			currentRecipient.sessionId !== recipient.sessionId
		) {
			notifyError(t("sidebarBrowser.annotationConversationChanged"));
			return;
		}
		try {
			if (withImage) {
				addBrowserVisualDraftForRecipient(
					{
						comment,
						image,
						source: {
							url: capture.url,
							title: capture.title,
							capturedAt: capture.capturedAt,
							mode: capture.mode,
							text: capture.text,
							selector: capture.selector ?? undefined,
							rect: capture.rect,
							viewport: capture.viewport,
						},
					},
					recipient,
				);
				close();
				presentAgentComposer({
					preserveCaret: true,
					scopeId: recipient.scopeId,
					recipient,
				});
			} else {
				close();
				addSelectionToChat({
					text: capture.text || capture.title || capture.url,
					sourcePath: capture.url,
					sourceUrl: capture.url,
					sourceTitle: capture.title,
					origin: "markdown",
					surface: "web",
					comment,
				});
			}
		} catch (error) {
			notifyError(t("sidebarBrowser.annotationFailed"), {
				description: errorText(error),
			});
		}
	};
	return (
		<>
			<Button
				type="button"
				variant={picking || preview ? "secondary" : "ghost"}
				size="icon-xs"
				disabled={!picking && !preview && disabled}
				aria-label={t("sidebarBrowser.annotate")}
				aria-pressed={picking || preview !== null}
				onClick={() => (picking || preview ? close() : void start())}
			>
				<MousePointer2 aria-hidden />
			</Button>
			{preview && container.current
				? createPortal(
						<BrowserAnnotationEditor
							capture={preview.capture}
							container={container.current}
							onClose={close}
							onAdd={add}
						/>,
						container.current,
					)
				: null}
		</>
	);
}

function BrowserAnnotationEditor({
	capture,
	container,
	onClose,
	onAdd,
}: {
	capture: BrowserCapture;
	container: HTMLDivElement;
	onClose: () => void;
	onAdd: (comment: string, withImage: boolean) => void;
}) {
	const { t } = useTranslation(["app", "common"]);
	const [comment, setComment] = useState("");
	const [withImage, setWithImage] = useState(true);
	const imageId = useId();
	const editor = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const [size, setSize] = useState({
		width: container.clientWidth,
		height: container.clientHeight,
		editorHeight: 120,
	});
	useLayoutEffect(() => {
		const update = () => {
			const next = {
				width: container.clientWidth,
				height: container.clientHeight,
				editorHeight: editor.current?.offsetHeight ?? 120,
			};
			setSize((old) =>
				old.width === next.width &&
				old.height === next.height &&
				old.editorHeight === next.editorHeight
					? old
					: next,
			);
		};
		const resize = new ResizeObserver(update);
		resize.observe(container);
		if (editor.current) resize.observe(editor.current);
		update();
		input.current?.focus({ preventScroll: true });
		return () => resize.disconnect();
	}, [container]);
	const padding = capture.mode === "region" ? 0 : 6;
	const left = Math.max(0, capture.rect.x - padding);
	const upper = Math.max(0, capture.rect.y - padding);
	const right = Math.min(
		capture.viewport.width,
		capture.rect.x + capture.rect.width + padding,
	);
	const lower = Math.min(
		capture.viewport.height,
		capture.rect.y + capture.rect.height + padding,
	);
	const rect = {
		x: (left / capture.viewport.width) * size.width,
		y: (upper / capture.viewport.height) * size.height,
		width: ((right - left) / capture.viewport.width) * size.width,
		height: ((lower - upper) / capture.viewport.height) * size.height,
	};
	const width = Math.min(340, Math.max(0, size.width - 16));
	const below = rect.y + rect.height + 8;
	const top = Math.max(
		8,
		below + size.editorHeight <= size.height - 8
			? below
			: rect.y - size.editorHeight - 8,
	);
	const type =
		elementTypes.find((type) => type === capture.elementType) ?? "element";
	return (
		<div
			className="absolute inset-0 z-10"
			data-browser-annotation-preview
			onPointerDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div
				className="pointer-events-none absolute rounded-sm border-[1.5px] border-primary bg-primary/5"
				style={{
					left: rect.x,
					top: rect.y,
					width: rect.width,
					height: rect.height,
				}}
			>
				<span className="absolute bottom-full left-[-1.5px] whitespace-nowrap rounded-t bg-primary px-1.5 py-0.5 text-caption text-primary-foreground">
					{t(`sidebarBrowser.elementTypes.${type}`)}
				</span>
			</div>
			<div
				ref={editor}
				data-annotation-ui
				className="origin-top absolute rounded-lg border bg-popover p-2 text-popover-foreground shadow-overlay motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:slide-in-from-top-1 duration-(--motion-duration-fast) ease-(--motion-ease-out) motion-reduce:animate-none"
				style={{
					width,
					left: Math.max(8, Math.min(rect.x, size.width - width - 8)),
					top,
				}}
			>
				<Textarea
					ref={input}
					value={comment}
					onChange={(event) => setComment(event.target.value)}
					maxLength={2000}
					rows={2}
					aria-label={t("sidebarBrowser.annotationComment")}
					placeholder={t("sidebarBrowser.annotationComment")}
					className="min-h-14 resize-none border-0 bg-transparent px-1 py-1 shadow-none focus-visible:ring-0"
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							onClose();
						}
						if (
							event.key === "Enter" &&
							!event.shiftKey &&
							!event.nativeEvent.isComposing
						) {
							event.preventDefault();
							event.stopPropagation();
							onAdd(comment, withImage);
						}
					}}
				/>
				<div className="mt-1 flex items-center justify-between gap-2">
					<label
						htmlFor={imageId}
						className="flex items-center gap-1.5 text-xs text-muted-foreground"
					>
						<Checkbox
							id={imageId}
							checked={withImage}
							onCheckedChange={(value) => setWithImage(value === true)}
						/>
						{t("sidebarBrowser.annotationIncludeImage")}
					</label>
					<div className="flex items-center gap-1">
						<Button
							type="button"
							size="sm"
							onClick={() => onAdd(comment, withImage)}
						>
							<MessageSquarePlus aria-hidden />
							{t("sidebarBrowser.addAnnotationToChat")}
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}
