"use client";

import { Copy, Download, Maximize2 } from "lucide-react";
import type { ComponentPropsWithoutRef } from "react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import {
	extractTableDataFromElement,
	tableDataToCSV,
	tableDataToTSV,
} from "streamdown";
import { downloadText } from "@/components/agent/rendering/plain-code-block";
import { tableElementToMarkdown } from "@/components/agent/rendering/table-markdown";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/core/utils";
import { copyTextToClipboard } from "@/lib/platform/clipboard";

type PlainTableProps = ComponentPropsWithoutRef<"table"> & { node?: unknown };

const formats = ["md", "csv", "tsv"] as const;
type Format = (typeof formats)[number];

function serialize(table: HTMLTableElement, format: Format) {
	if (format === "md") return tableElementToMarkdown(table);
	const data = extractTableDataFromElement(table);
	return format === "csv" ? tableDataToCSV(data) : tableDataToTSV(data);
}

const iconButtonClass =
	"size-7 opacity-70 hover:opacity-100 focus-visible:opacity-100";

export function PlainTable({
	className,
	node: _node,
	...props
}: PlainTableProps) {
	const { t } = useTranslation("aiElements");
	const ref = useRef<HTMLTableElement>(null);
	const tableProps = {
		...props,
		className: cn("w-full caption-bottom text-sm", className),
	};
	// Export from the inline table in both views so the same TeX and link
	// annotations are used, even while a streamed answer is still growing.
	const actions = (["copy", "download"] as const).map((action) => {
		const copy = action === "copy";
		const label = t(`table.${action}`);
		const Icon = copy ? Copy : Download;
		const labels = {
			md: copy ? t("table.copyAsMarkdown") : t("table.downloadAsMarkdown"),
			csv: copy ? t("table.copyAsCsv") : t("table.downloadAsCsv"),
			tsv: copy ? t("table.copyAsTsv") : null,
		};
		return (
			<DropdownMenu key={action}>
				<DropdownMenuTrigger asChild>
					<Button
						variant="ghost"
						size="icon"
						className={iconButtonClass}
						title={label}
						aria-label={label}
					>
						<Icon className="size-4" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end">
					{formats.map(
						(format) =>
							labels[format] && (
								<DropdownMenuItem
									key={format}
									onSelect={() => {
										if (!ref.current) return;
										const text = serialize(ref.current, format);
										if (copy)
											void copyTextToClipboard(text, { successMessage: label });
										else downloadText(`table.${format}`, text);
									}}
								>
									{labels[format]}
								</DropdownMenuItem>
							),
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		);
	});

	return (
		<Dialog>
			<div className="group/table relative my-4 overflow-x-auto">
				<table {...tableProps} ref={ref} />
				<div className="absolute right-2 top-2 flex items-center gap-1 rounded-md border bg-background/95 p-1 opacity-0 shadow-raised transition-opacity focus-within:opacity-100 group-hover/table:opacity-100">
					{actions}
					<DialogTrigger asChild>
						<Button
							variant="ghost"
							size="icon"
							className={iconButtonClass}
							title={t("table.viewFullscreen")}
							aria-label={t("table.viewFullscreen")}
						>
							<Maximize2 className="size-4" />
						</Button>
					</DialogTrigger>
				</div>
			</div>
			<DialogContent
				data-agentero-table-fullscreen
				aria-describedby={undefined}
				className="flex h-full max-w-full flex-col gap-0 rounded-none bg-background p-0 sm:max-w-full"
			>
				<DialogTitle className="sr-only">
					{t("table.viewFullscreen")}
				</DialogTitle>
				<div className="flex h-12 shrink-0 items-center justify-end border-b pr-14">
					{actions}
				</div>
				<div className="min-h-0 flex-1 overflow-auto p-6 [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10 [&_thead]:bg-muted">
					<table {...tableProps} />
				</div>
			</DialogContent>
		</Dialog>
	);
}
