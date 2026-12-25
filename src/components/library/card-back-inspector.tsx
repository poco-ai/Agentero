import { ExternalLink } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/core/utils";
import type { PaperMetadata } from "@/lib/paper";
import {
	type CustomProperty,
	type PropertyOption,
	propertyType,
} from "@/lib/paper/custom-properties-store";
import { openExternalUrl } from "@/lib/platform/open-external";
import {
	type TagColorId,
	tagChipStyle,
	tagSwatchStyle,
} from "@/lib/ui/tag-colors";

function parseStandaloneHttpUrl(value: string): string | null {
	const trimmed = value.trim();
	if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
	try {
		const url = new URL(trimmed);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.href
			: null;
	} catch {
		return null;
	}
}

function SelectOptionBadge({ option }: { option: PropertyOption }) {
	return (
		<span
			className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full px-2 py-0.5 font-medium text-xs"
			style={tagChipStyle(option.color as TagColorId | null)}
		>
			{option.color ? (
				<span
					className="size-1.5 shrink-0 rounded-full"
					style={tagSwatchStyle(option.color as TagColorId | null)}
				/>
			) : null}
			<span className="truncate">{option.name}</span>
		</span>
	);
}

function TextFieldDisplay({ value }: { value: string }) {
	const href = parseStandaloneHttpUrl(value);
	if (href) {
		const label = value.replace(/^https?:\/\//i, "");
		return (
			<button
				type="button"
				onClick={(e) => {
					e.stopPropagation();
					openExternalUrl(href);
				}}
				className="inline-flex max-w-full items-center gap-1 text-left font-medium text-primary text-xs hover:underline"
			>
				<span className="truncate">{label}</span>
				<ExternalLink className="size-3 shrink-0 opacity-75" aria-hidden />
			</button>
		);
	}
	return (
		<p className="text-foreground/90 text-[14px] leading-[22px] whitespace-pre-wrap break-words">
			{value}
		</p>
	);
}

export function CardBackInspector({
	paper,
	selectedProperties,
	flipped,
}: {
	paper: PaperMetadata;
	selectedProperties: CustomProperty[];
	flipped: boolean;
}) {
	const { t } = useTranslation("sidebar");

	const { compactProps, blockProps } = useMemo(() => {
		const compact: { prop: CustomProperty; option: PropertyOption }[] = [];
		const block: { prop: CustomProperty; value: string }[] = [];
		for (const prop of selectedProperties) {
			const value = paper.custom_props?.[prop.id];
			if (!value?.trim()) continue;
			if (propertyType(prop) === "text") block.push({ prop, value });
			else {
				const option = prop.options.find((o) => o.id === value);
				if (option) compact.push({ prop, option });
			}
		}
		return { compactProps: compact, blockProps: block };
	}, [selectedProperties, paper]);

	if (compactProps.length === 0 && blockProps.length === 0) {
		return (
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 pb-6 text-center">
				<span className="text-muted-foreground text-xs">
					{t("papersLibrary.cardBackEmpty")}
				</span>
			</div>
		);
	}

	return (
		<div
			data-card-back-scroll
			tabIndex={flipped ? 0 : -1}
			className="agentero-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain mb-11 px-4 pt-3.5 pb-5 select-text [mask-image:linear-gradient(to_bottom,black_calc(100%_-_1rem),transparent)]"
		>
			{compactProps.length > 0 ? (
				<dl className="divide-y divide-border/50">
					{compactProps.map(({ prop, option }) => (
						<div
							key={prop.id}
							className="flex items-center justify-between gap-3 py-1.5 first:pt-0"
						>
							<dt
								className="max-w-[46%] shrink-0 truncate font-medium text-xs text-muted-foreground"
								title={prop.name}
							>
								{prop.name}
							</dt>
							<dd className="min-w-0 text-right">
								<SelectOptionBadge option={option} />
							</dd>
						</div>
					))}
				</dl>
			) : null}

			{blockProps.length > 0 ? (
				<div
					className={cn(
						"space-y-2.5",
						compactProps.length > 0 &&
							"mt-2.5 border-t border-border/50 pt-2.5",
					)}
				>
					{blockProps.map(({ prop, value }) => (
						<div key={prop.id}>
							<div
								className="mb-1 truncate font-medium text-xs text-muted-foreground"
								title={prop.name}
							>
								{prop.name}
							</div>
							<TextFieldDisplay value={value} />
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}
