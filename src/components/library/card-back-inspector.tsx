import { ExternalLink } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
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
	return <span className="whitespace-pre-wrap">{value}</span>;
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

	const rows = useMemo(() => {
		type Badge = { prop: CustomProperty; option: PropertyOption };
		const rows: ({ prop: CustomProperty; value: string } | Badge[])[] = [];
		for (const prop of selectedProperties) {
			const value = paper.custom_props?.[prop.id];
			if (!value?.trim()) continue;
			if (propertyType(prop) === "text") rows.push({ prop, value });
			else {
				const option = prop.options.find((o) => o.id === value);
				if (!option) continue;
				// Keep adjacent badges together without moving them past text fields.
				const last = rows.at(-1);
				if (Array.isArray(last)) last.push({ prop, option });
				else rows.push([{ prop, option }]);
			}
		}
		return rows;
	}, [selectedProperties, paper]);

	if (rows.length === 0) {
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
			className="agentero-scroll flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-5 pt-5 pb-12 select-text [mask-image:linear-gradient(to_bottom,black_calc(100%_-_2.625rem),transparent_calc(100%_-_0.375rem))]"
		>
			{rows.map((row) =>
				Array.isArray(row) ? (
					<dl
						key={row[0].prop.id}
						className="flex shrink-0 flex-wrap gap-2 last:mt-auto"
					>
						{row.map(({ prop, option }) => (
							<div
								key={prop.id}
								className="min-w-0 max-w-full"
								title={`${prop.name} · ${option.name}`}
							>
								<dt className="sr-only">{prop.name}</dt>
								<dd className="flex">
									<SelectOptionBadge option={option} />
								</dd>
							</div>
						))}
					</dl>
				) : (
					<p
						key={row.prop.id}
						className="group/field shrink-0 text-[15px] leading-[1.7] wrap-anywhere"
					>
						<span className="mr-2 rounded-md bg-brand/10 px-1.5 py-0.5 align-[1px] font-semibold text-[13px] text-brand-ink group-even/field:bg-success/10 group-even/field:text-success-ink">
							{row.prop.name}
						</span>
						<TextFieldDisplay value={row.value} />
					</p>
				),
			)}
		</div>
	);
}
