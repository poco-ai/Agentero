// biome-ignore-all lint/security/noDangerouslySetInnerHtml: Mermaid strict mode produces the SVG markup shown in this preview.
"use client";

import { common } from "lowlight";
import { CheckIcon, CopyIcon, PencilIcon, WorkflowIcon } from "lucide-react";
import { NodeApi, type TCodeBlockElement, type TCodeSyntaxLeaf } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	PlateLeaf,
	type PlateLeafProps,
	useEditorRef,
	useElement,
	useReadOnly,
	useSelected,
} from "platejs/react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { useMarkdownExportMode } from "@/components/editor/markdown-export-mode-context";
import { MermaidDiagram } from "@/components/markdown/mermaid-diagram";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/components/ui/command";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";

// Mermaid is preserved as code-block metadata even though it is not included
// in lowlight's common syntax bundle.
const LANGUAGES = [...new Set([...Object.keys(common), "mermaid"])].sort();

/**
 * Languages that mean "no highlighting". Selecting one clears the persisted
 * `lang` (writes `undefined`) so the block serializes as a bare fenced block
 * rather than ```` ```plaintext ````, while still matching the "plain" intent.
 * lowlight treats both undefined and "plaintext" as a no-op (no decorations).
 */
const PLAIN_LANGS = new Set(["plaintext", "plain"]);

function CodeLanguageSelect() {
	const { t } = useTranslation("editor");
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const element = useElement<TCodeBlockElement>();
	const [open, setOpen] = React.useState(false);

	// Read-only / preview views don't expose the language picker; highlighting
	// still renders from the persisted `lang` attribute.
	if (readOnly) return null;

	// `lang: undefined` (no highlighting) is represented in the picker by the
	// `plaintext` option.
	const current = element.lang ?? "";
	const value = current ? current : "plaintext";
	const label = current ? current : t("codeBlock.plainText");

	const onSelect = (next: string) => {
		// Plain variants clear `lang` so the block serializes without a fence lang.
		const lang = PLAIN_LANGS.has(next) ? undefined : next;
		editor.tf.setNodes<TCodeBlockElement>({ lang }, { at: element });
		setOpen(false);
	};

	return (
		<div contentEditable={false}>
			<Popover open={open} onOpenChange={setOpen} modal={false}>
				<PopoverTrigger asChild>
					<button
						type="button"
						aria-label={t("codeBlock.languageLabel")}
						className={cn(
							"flex h-6 items-center rounded-md bg-background px-1.5 font-mono text-xs text-muted-foreground opacity-0 transition-opacity hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100",
						)}
					>
						{label}
					</button>
				</PopoverTrigger>
				<PopoverContent
					align="end"
					className="w-48 p-0"
					onOpenAutoFocus={(event) => {
						// Keep the editor selection, then focus the language search
						// so "Plain text" / 纯文本 opens ready to filter.
						event.preventDefault();
						const root = event.currentTarget;
						if (!(root instanceof HTMLElement)) return;
						const focusSearch = () => {
							root
								.querySelector<HTMLElement>("[data-slot='command-input']")
								?.focus();
						};
						focusSearch();
						window.requestAnimationFrame(focusSearch);
					}}
				>
					<Command value={value}>
						<CommandInput placeholder={t("codeBlock.search")} />
						<CommandList className="max-h-[40vh]">
							<CommandEmpty>{t("codeBlock.noMatch")}</CommandEmpty>
							<CommandGroup>
								{LANGUAGES.map((lang) => (
									<LanguageItem
										key={lang}
										value={lang}
										label={lang}
										selected={value === lang}
										onSelect={onSelect}
									/>
								))}
							</CommandGroup>
						</CommandList>
					</Command>
				</PopoverContent>
			</Popover>
		</div>
	);
}

function LanguageItem({
	value,
	label,
	selected,
	onSelect,
}: {
	value: string;
	label: string;
	selected: boolean;
	onSelect: (value: string) => void;
}) {
	return (
		<CommandItem
			value={value}
			onSelect={() => onSelect(value)}
			data-checked={selected ? "true" : undefined}
		>
			<span className="font-mono">{label}</span>
		</CommandItem>
	);
}

function CopyCodeButton({ element }: { element: TCodeBlockElement }) {
	const { t } = useTranslation("editor");
	const [copied, setCopied] = React.useState(false);
	const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

	React.useEffect(
		() => () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		},
		[],
	);

	const onCopy = async () => {
		// Per code_line: stringify each line, then join with "\n". Using
		// NodeApi.string on the whole code_block would flatten all descendant text
		// without inserting line breaks (Slate joins text nodes with ""), so lines
		// would collapse into one. Mirrors platejs's codeBlockToDecorations.
		const text = element.children
			.map((line) => NodeApi.string(line))
			.join("\n");
		const ok = await copyTextToClipboard(text, {
			errorMessage: t("codeBlock.copyFailed"),
		});
		if (!ok) return;
		setCopied(true);
		if (timerRef.current) clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => setCopied(false), 1500);
	};

	return (
		<div contentEditable={false}>
			<TooltipProvider delayDuration={300}>
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							aria-label={t("codeBlock.copy")}
							onClick={onCopy}
							className={cn(
								"flex size-6 items-center justify-center rounded-md bg-background text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none group-focus-within:opacity-100 group-hover:opacity-100",
							)}
						>
							{copied ? (
								<CheckIcon className="size-3.5 text-green-600 dark:text-green-500" />
							) : (
								<CopyIcon className="size-3.5" />
							)}
						</button>
					</TooltipTrigger>
					<TooltipContent>{t("codeBlock.copy")}</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		</div>
	);
}

function MermaidModeButton({
	showSource,
	onEdit,
	onPreview,
}: {
	showSource: boolean;
	onEdit: () => void;
	onPreview: () => void;
}) {
	const { t } = useTranslation("editor");
	const label = showSource
		? t("codeBlock.showDiagram")
		: t("codeBlock.editSource");

	return (
		<div contentEditable={false}>
			<TooltipProvider delayDuration={300}>
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							aria-label={label}
							onClick={showSource ? onPreview : onEdit}
							onMouseDown={(event) => {
								// Keep the editor's focus: the caret is moved into the code
								// block by the click handler, not by this button.
								event.preventDefault();
							}}
							className="flex size-6 items-center justify-center rounded-md bg-background text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none group-focus-within:opacity-100 group-hover:opacity-100"
						>
							{showSource ? (
								<WorkflowIcon className="size-3.5" />
							) : (
								<PencilIcon className="size-3.5" />
							)}
						</button>
					</TooltipTrigger>
					<TooltipContent>{label}</TooltipContent>
				</Tooltip>
			</TooltipProvider>
		</div>
	);
}

function MermaidPreview({ source }: { source: string }) {
	const { t } = useTranslation("editor");
	const exportMode = useMarkdownExportMode();

	return (
		<div className="bg-background py-2" contentEditable={false}>
			<MermaidDiagram
				defer={!exportMode}
				errorLabel={t("codeBlock.mermaidPreviewError")}
				label={t("codeBlock.mermaidPreview")}
				source={source}
			/>
		</div>
	);
}

export function CodeBlockElement(props: PlateElementProps<TCodeBlockElement>) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const selected = useSelected();
	const isMermaid = props.element.lang?.toLowerCase() === "mermaid";
	const source = isMermaid
		? props.element.children.map((line) => NodeApi.string(line)).join("\n")
		: "";
	// Mermaid blocks read as diagrams: the source only appears while the block
	// itself is being edited, so notes are not dominated by diagram code.
	const showSource = !isMermaid || (!readOnly && selected);

	const startEditing = React.useCallback(() => {
		const at = editor.api.end(props.path);
		if (!at) return;
		editor.tf.select({ anchor: at, focus: at });
		editor.tf.focus({ at: { anchor: at, focus: at } });
	}, [editor, props.path]);

	const showDiagram = React.useCallback(() => {
		editor.tf.deselect();
	}, [editor]);

	return (
		// Constrain width so long lines overflow inside <pre> (scroll), not the editor.
		// Use agentero-scroll-both: agentero-scroll sets overflow-x:hidden (unlayered CSS
		// beats Tailwind overflow-x-auto). The x-only modifier lets vertical wheel
		// input continue to the document scroller. whitespace-pre overrides editor
		// break-spaces.
		<PlateElement className="max-w-full min-w-0 py-1" {...props}>
			<div
				className={cn(
					"agentero-codeblock group relative max-w-full min-w-0 overflow-hidden rounded-md",
					showSource ? "bg-muted/50" : "bg-background",
				)}
			>
				<div
					contentEditable={false}
					className="absolute top-1.5 right-1.5 z-10 flex items-center gap-1"
				>
					{isMermaid && !readOnly ? (
						<MermaidModeButton
							onEdit={startEditing}
							onPreview={showDiagram}
							showSource={showSource}
						/>
					) : null}
					<CodeLanguageSelect />
					<CopyCodeButton element={props.element} />
				</div>
				<pre
					className={cn(
						"agentero-scroll-both agentero-scroll-x-only max-w-full overflow-x-auto p-4 font-mono text-sm leading-[normal] whitespace-pre [tab-size:2]",
						!showSource && "hidden",
					)}
				>
					<code className="block w-max min-w-full">{props.children}</code>
				</pre>
				{isMermaid && !showSource ? <MermaidPreview source={source} /> : null}
			</div>
		</PlateElement>
	);
}

export function CodeLineElement(props: PlateElementProps) {
	return <PlateElement className="block whitespace-pre" {...props} />;
}

export function CodeSyntaxLeaf(props: PlateLeafProps<TCodeSyntaxLeaf>) {
	const tokenClassName = props.leaf.className as string;

	return <PlateLeaf className={tokenClassName} {...props} />;
}
