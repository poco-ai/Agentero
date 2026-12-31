import { ListFilter } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewIcon } from "@/components/icons/paper-service-icons";
import { Button } from "@/components/ui/button";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/core/utils";
import {
	filteringReviews,
	NO_REVIEW_FILTER,
	type ReviewFilter,
	type ReviewListing,
} from "@/lib/paper/openreview-discovery";

function Facet<T extends string>({
	label,
	value,
	choices,
	text,
	onChange,
}: {
	label: string;
	value: T;
	choices: readonly T[];
	text: (key: T) => string;
	onChange: (value: T) => void;
}) {
	return (
		<div className="grid grid-cols-[minmax(5rem,auto)_1fr] items-center gap-2 text-xs">
			<span className="text-muted-foreground">{label}</span>
			<Select
				value={value || "all"}
				onValueChange={(key) => {
					const choice = choices.find((item) => (item || "all") === key);
					if (choice !== undefined) onChange(choice);
				}}
			>
				<SelectTrigger
					aria-label={label}
					size="sm"
					className="min-w-0 w-full text-xs"
				>
					<SelectValue />
				</SelectTrigger>
				<SelectContent className="max-w-72">
					{choices.map((item) => (
						<SelectItem
							key={item}
							value={item || "all"}
							className="text-xs break-words"
						>
							{text(item)}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
		</div>
	);
}

type Props = {
	rows: readonly ReviewListing[];
	filter: ReviewFilter;
	onChange: (filter: ReviewFilter) => void;
	onlyLinked?: boolean;
	children?: ReactNode;
	compact?: boolean;
};
function Facets({ rows, filter, onChange, onlyLinked }: Props) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const venues = new Map<string, string>();
	const years = new Set<string>();
	for (const row of rows) {
		if (row.venue) venues.set(row.venue.toLowerCase(), row.venue);
		if (row.year) years.add(row.year);
	}
	if (filter.venue) venues.set(filter.venue.toLowerCase(), filter.venue);
	if (filter.year) years.add(filter.year);
	const statuses: ReviewFilter["status"][] = [
		"all",
		"reviews",
		"empty",
		"unchecked",
		"blocked",
		"noPublic",
		"failed",
	];
	if (!onlyLinked) statuses.push("linked", "unlinked", "candidates");
	return (
		<>
			<Facet
				label={t("status")}
				value={filter.status}
				choices={statuses}
				text={(key) => t(key)}
				onChange={(status) => onChange({ ...filter, status })}
			/>
			<Facet
				label={t("venue")}
				value={filter.venue}
				choices={[
					"",
					...[...venues.values()].sort((a, b) => a.localeCompare(b)),
				]}
				text={(key) => key || t("all")}
				onChange={(venue) => onChange({ ...filter, venue })}
			/>
			<Facet
				label={t("year")}
				value={filter.year}
				choices={["", ...[...years].sort().reverse()]}
				text={(key) => key || t("all")}
				onChange={(year) => onChange({ ...filter, year })}
			/>
			<Facet
				label={t("outcome")}
				value={filter.outcome}
				choices={
					[
						"all",
						"accepted",
						"rejected",
						"withdrawn",
						"other",
						"unknown",
					] as const
				}
				text={(key) => t(key)}
				onChange={(outcome) => onChange({ ...filter, outcome })}
			/>
			<p className="text-xs leading-relaxed text-muted-foreground">
				{t("filterHint")}
			</p>
		</>
	);
}

export function OpenReviewFilters(props: Props) {
	const { t } = useTranslation("sidebar", { keyPrefix: "openReviewDiscovery" });
	const active = filteringReviews(props.filter);
	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					title={t("filter")}
					aria-label={t("filter")}
					aria-pressed={active}
					className={cn(
						"gap-1.5 text-xs text-muted-foreground",
						active && "bg-accent text-foreground ring-1 ring-ring/40",
					)}
				>
					<OpenReviewIcon className="size-3.5" />
					{!props.compact && "OpenReview"}
					<ListFilter className="size-3.5" aria-hidden />
				</Button>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1rem)] gap-2.5 overflow-y-auto bg-popover"
			>
				<div className="flex items-center justify-between gap-2">
					<span className="font-semibold">OpenReview</span>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						disabled={!active}
						onClick={() => props.onChange(NO_REVIEW_FILTER)}
					>
						{t("clear")}
					</Button>
				</div>
				<Facets {...props} />
				{props.children}
			</PopoverContent>
		</Popover>
	);
}
