import { Check, Copy } from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";

const COPY_RESET_MS = 1500;

/**
 * Compact icon button that copies a layout figure/table/algorithm/formula as a
 * Markdown image link synchronously inside the click gesture (required by
 * WKWebView clipboard activation).
 */
export function FigureCopyButton({
	markdown,
	variant,
	compact = false,
	onEnsureImages,
	className,
}: {
	markdown: string;
	variant: "panel" | "pdf";
	compact?: boolean;
	onEnsureImages?: () => void;
	className?: string;
}) {
	const { t } = useTranslation("viewer");
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), COPY_RESET_MS);
		return () => clearTimeout(timer);
	}, [copied]);

	const label = copied ? t("selection.copied") : t("figures.copyMarkdown");

	const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
		event.preventDefault();
		event.stopPropagation();
		onEnsureImages?.();
		void copyTextToClipboard(markdown, {
			successMessage: t("figures.markdownCopied"),
			errorMessage: t("selection.copyFailed"),
		}).then((ok) => {
			if (ok) setCopied(true);
		});
	};

	return (
		<button
			type="button"
			data-pdf-chrome={variant === "pdf" ? "" : undefined}
			data-layout-copy-button={variant === "pdf" ? "" : undefined}
			aria-label={label}
			title={label}
			className={cn(
				"flex items-center justify-center rounded backdrop-blur-sm transition-colors",
				"focus-visible:outline-1 focus-visible:outline-ring focus-visible:outline-offset-1",
				variant === "panel"
					? "bg-background/80 text-muted-foreground hover:bg-background hover:text-foreground"
					: "bg-background/85 text-muted-foreground shadow-sm ring-1 ring-border/60 hover:bg-background hover:text-foreground",
				compact ? "size-5" : "size-6",
				className,
			)}
			onPointerDown={(event) => event.stopPropagation()}
			onClick={handleClick}
		>
			{copied ? (
				<Check className="size-3 text-success" aria-hidden />
			) : (
				<Copy className="size-3" aria-hidden />
			)}
		</button>
	);
}
