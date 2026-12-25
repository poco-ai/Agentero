import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AUDIT_FOCUS_RING } from "@/components/writing/audit/audit-summary";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import {
	type StructureFinding,
	structureFindingMessage,
} from "@/lib/writing/citation-audit";

const KIND_STYLE: Record<
	string,
	{
		icon: typeof CircleAlert;
		pill: string;
		cardEdge: string;
	}
> = {
	"missing-key": {
		icon: CircleAlert,
		pill: "border-destructive-border bg-destructive-surface text-destructive-ink",
		cardEdge:
			"border-(--hairline) border-l-2 border-l-destructive/80 bg-destructive-surface/40",
	},
	"duplicate-key": {
		icon: TriangleAlert,
		pill: "border-warning-border bg-warning-surface text-warning-ink",
		cardEdge:
			"border-(--hairline) border-l-2 border-l-warning/80 bg-warning-surface/40",
	},
	"unused-entry": {
		icon: Info,
		pill: "border-(--hairline) bg-muted/70 text-muted-foreground",
		cardEdge: "border-(--hairline) bg-(--surface-card-inset)",
	},
};

export function StructureFindingRow({
	finding,
	onJump,
}: {
	finding: StructureFinding;
	onJump: (finding: StructureFinding) => void;
}) {
	const { t } = useTranslation("citationAudit");
	const style = KIND_STYLE[finding.kind] ?? KIND_STYLE["unused-entry"];
	const Icon = style.icon;
	const kindLabel =
		finding.kind === "missing-key" ||
		finding.kind === "duplicate-key" ||
		finding.kind === "unused-entry"
			? t(`structureKind.${finding.kind}`)
			: finding.kind;

	return (
		<button
			type="button"
			className={cn(
				AUDIT_FOCUS_RING,
				"block w-full rounded-card border px-2.5 py-2 text-left transition-all hover:border-(--hairline-strong) hover:bg-card hover:shadow-raised",
				style.cardEdge,
			)}
			onClick={() => onJump(finding)}
		>
			<div className="flex items-center gap-1.5">
				<span
					className={cn(
						"inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-micro leading-none font-medium",
						style.pill,
					)}
				>
					<Icon className="size-2.5 shrink-0" aria-hidden />
					{kindLabel}
				</span>
				<span className="min-w-0 truncate rounded-chip bg-muted/80 px-1.5 py-0.5 font-mono text-micro leading-none font-medium text-foreground/85">
					{finding.key}
				</span>
				<span className="ml-auto shrink-0 font-mono text-micro text-muted-foreground tabular-nums">
					{basenameOf(finding.path)}:{finding.line}
				</span>
			</div>
			<p className="mt-1.5 text-caption leading-snug text-foreground/85">
				{structureFindingMessage(t, finding)}
			</p>
		</button>
	);
}
