"use client";

import { Download, WrapText } from "lucide-react";
import {
	type ComponentPropsWithoutRef,
	isValidElement,
	type ReactNode,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { CodeBlockContent } from "@/components/agent/rendering/code-block";
import { Button } from "@/components/ui/button";
import {
	CodeBlock,
	CodeBlockActions,
	CodeBlockCopyButton,
	CodeBlockHeader,
	CodeBlockTitle,
} from "@/components/ui/code-block";
import { cn } from "@/lib/core/utils";

export function downloadText(filename: string, text: string) {
	const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}

export function extractText(node: ReactNode): string {
	if (node == null || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(extractText).join("");
	if (isValidElement(node)) {
		const props = node.props as { children?: ReactNode };
		return extractText(props.children);
	}
	return "";
}

export function extractLanguage(className?: string): string {
	const match = className?.match(/language-([^\s]+)/);
	return match?.[1] ?? "";
}

const LANGUAGE_EXTENSIONS: Record<string, string> = {
	typescript: "ts",
	javascript: "js",
	tsx: "tsx",
	jsx: "jsx",
	python: "py",
	json: "json",
	rust: "rs",
	go: "go",
	markdown: "md",
	md: "md",
	html: "html",
	css: "css",
	scss: "scss",
	shell: "sh",
	bash: "sh",
	sh: "sh",
	zsh: "sh",
	yaml: "yml",
	yml: "yml",
	toml: "toml",
	sql: "sql",
	text: "txt",
	plaintext: "txt",
	txt: "txt",
};

function extensionFor(language: string): string {
	if (!language) return "txt";
	const mapped = LANGUAGE_EXTENSIONS[language.toLowerCase()];
	if (mapped) return mapped;
	return /^[a-z0-9.+_-]+$/i.test(language) ? language : "txt";
}

type PlainCodeBlockProps = ComponentPropsWithoutRef<"code"> & {
	node?: unknown;
};

export function PlainCodeBlock({
	children,
	className,
	node: _node,
	...props
}: PlainCodeBlockProps) {
	const isInline = !("data-block" in props);
	if (isInline) {
		return (
			<code
				className={cn(
					"rounded bg-muted px-1.5 py-0.5 font-mono text-sm",
					className,
				)}
				data-streamdown="inline-code"
				{...props}
			>
				{children}
			</code>
		);
	}

	const language = extractLanguage(className);
	const code = extractText(children).replace(/\n$/, "");

	return <PlainCodeBlockView code={code} language={language} />;
}

export function PlainCodeBlockView({
	code,
	language,
}: {
	code: string;
	language: string;
}) {
	const { t } = useTranslation("aiElements");
	const lang = language || "text";

	const [wrap, setWrap] = useState(false);
	const label = (language || "text").toLowerCase();
	return (
		<CodeBlock className="my-3 overflow-clip bg-background">
			<CodeBlockHeader className="sticky top-0 z-10 border-b bg-muted py-2">
				<CodeBlockTitle
					className="font-mono text-xs text-muted-foreground"
					title={label}
				>
					{label}
				</CodeBlockTitle>
				<CodeBlockActions>
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						aria-pressed={wrap}
						aria-label={t("code.wrap")}
						title={t("code.wrap")}
						onClick={() => setWrap(!wrap)}
					>
						<WrapText />
					</Button>
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						aria-label={t("code.download")}
						title={t("code.download")}
						onClick={() => downloadText(`code.${extensionFor(language)}`, code)}
					>
						<Download />
					</Button>
					<CodeBlockCopyButton value={code} title={t("code.copy")} />
				</CodeBlockActions>
			</CodeBlockHeader>
			<CodeBlockContent
				code={code}
				language={lang}
				wrap={wrap}
				className="data-wrap:wrap-anywhere"
			/>
		</CodeBlock>
	);
}
