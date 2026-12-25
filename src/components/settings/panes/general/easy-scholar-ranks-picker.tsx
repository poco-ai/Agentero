/**
 * Dropdown that selects and orders which EasyScholar rank systems the Library
 * table and Paper Info display. Tags are stored for every system by the Host,
 * so this is a display-only filter: toggling or reordering never refetches or
 * rewrites metadata.
 */
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { EasyScholarRanksList } from "@/components/paper/easy-scholar-ranks-list";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import type { EasyScholarRankId } from "@/lib/settings/easy-scholar-ranks";

const TRIGGER_CLASS =
	"flex min-h-8 w-full min-w-0 flex-1 flex-wrap items-center gap-1 rounded-lg border border-input bg-transparent px-1.5 py-1 text-left text-xs outline-none transition-[color,background-color,border-color,box-shadow] duration-(--motion-duration-fast) ease-(--motion-ease-out) hover:bg-muted/30 focus-visible:border-ring/60 focus-visible:ring-2 focus-visible:ring-ring/25 dark:bg-input/30";

export function EasyScholarRanksPicker({
	ranks,
	onChange,
}: {
	ranks: readonly EasyScholarRankId[];
	onChange: (next: EasyScholarRankId[]) => void;
}) {
	const { t } = useTranslation("settings");

	return (
		<Popover>
			<PopoverTrigger asChild>
				<button id="easy-scholar-ranks" type="button" className={TRIGGER_CLASS}>
					{ranks.length ? (
						ranks.map((id) => (
							<span
								key={id}
								className="rounded bg-muted px-1.5 py-0.5 text-caption text-muted-foreground leading-none"
							>
								{t(`general.easyScholar.rankNames.${id}`)}
							</span>
						))
					) : (
						<span className="px-1 text-muted-foreground/60">
							{t("general.easyScholar.ranksPlaceholder")}
						</span>
					)}
					<ChevronDown
						className="ml-auto size-3.5 shrink-0 text-muted-foreground"
						aria-hidden
					/>
				</button>
			</PopoverTrigger>
			<PopoverContent
				align="start"
				className="w-60 p-1.5"
				onOpenAutoFocus={(e) => e.preventDefault()}
			>
				<EasyScholarRanksList ranks={ranks} onChange={onChange} />
			</PopoverContent>
		</Popover>
	);
}
