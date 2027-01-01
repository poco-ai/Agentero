import {
	ArrowRight,
	CheckCheck,
	CircleAlert,
	FileX2,
	Languages,
	Layers3,
	ListChevronsUpDown,
	LoaderCircle,
	type LucideIcon,
	NotebookPen,
	ScanText,
	TriangleAlert,
} from "lucide-react";
import { DropdownMenu as Menu } from "radix-ui";
import type { SyntheticEvent } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { errorText } from "@/lib/core/error";
import { cn } from "@/lib/core/utils";
import {
	paperResources,
	type ResourceState,
	resourceSummary,
} from "@/lib/paper/resources";
import { notifyError } from "@/lib/platform/notify";
import {
	completionAction,
	type PaperResourceAction,
	runPaperResourceAction,
	translationAction,
} from "@/lib/workspace/papers/resources";

// Keep resource actions out of the paper's open, drag and selection handlers.
const stop = (event: SyntheticEvent) => event.stopPropagation();
const resourceEvents = {
	onPointerDown: stop,
	onClick: stop,
	onDoubleClick: stop,
	onKeyDown: stop,
};

type ResourceItem = {
	icon: LucideIcon;
	label: string;
	action: PaperResourceAction | undefined;
	detail?: string;
};

const busy = (state: ResourceState) =>
	state === "running" || state === "queued";

function tone(state: ResourceState) {
	if (busy(state)) return "text-brand-ink";
	if (state === "failed" || state === "no_pdf") return "text-destructive";
	if (state === "warning" || state === "incomplete" || state === "partial")
		return "text-warning-ink";
	return "text-muted-foreground";
}

export function PaperResourceSummary({
	path,
	surface,
}: {
	path: string;
	surface: "list" | "card";
}) {
	const resources = useStore(paperResources, (s) => s.rows.get(path));
	const { t } = useTranslation("sidebar");
	if (!resources) return null;
	const { layout, translation, notes, reading } = resources;
	const { states, lead, state, missing } = resourceSummary(resources);
	const pdf = layout.status !== "no_pdf";
	const items: Record<keyof typeof states, ResourceItem> = {
		notes: {
			icon: NotebookPen,
			label: t(
				reading
					? "resources.reading"
					: notes
						? "resources.hasNotes"
						: "resources.noNotes",
			),
			action: completionAction(notes ? "reread" : "notes", resources),
		},
		translation: {
			icon: Languages,
			label: t(`resources.translationState.${translation}`),
			action: busy(layout.status)
				? undefined
				: pdf
					? translationAction(resources)
					: "download",
			detail: resources.translationError,
		},
		layout: {
			icon: ScanText,
			label: t(`resources.layoutState.${layout.status}`),
			action:
				busy(layout.status) || busy(translation)
					? undefined
					: !pdf
						? "download"
						: layout.status === "ready"
							? "view"
							: layout.status === "missing"
								? "analyze"
								: "retry",
			detail:
				layout.error ||
				(layout.warning_pages?.length
					? t("resources.warningPages", {
							pages: layout.warning_pages.join(", "),
						})
					: undefined),
		},
	};
	const run = (action: PaperResourceAction) => {
		void runPaperResourceAction(action, resources).catch((error) =>
			notifyError(errorText(error)),
		);
	};
	const complete = state === "ready" || state === "available";
	const multiple = state === "missing" && missing > 1;
	const primary = items[lead];
	// A lone gap can be filled immediately. Keep diagnostics and other
	// outstanding resources reachable through the same summary button.
	const direct =
		(state === "missing" && missing === 1) ||
		(state === "partial" && missing === 0)
			? primary.action
			: undefined;
	const label = complete
		? t("resources.complete")
		: multiple
			? t("resources.missingCount", { count: missing })
			: primary.label;
	const verb = direct ? t(`resources.action.${direct}`) : t("resources.show");
	const Icon = complete
		? CheckCheck
		: multiple
			? Layers3
			: busy(state)
				? LoaderCircle
				: state === "failed"
					? CircleAlert
					: state === "no_pdf"
						? FileX2
						: state === "warning" || state === "incomplete"
							? TriangleAlert
							: primary.icon;
	const ActionIcon = direct ? Icon : ListChevronsUpDown;
	const summary = (
		<span className="grid min-w-0 text-left">
			<span className="col-start-1 row-start-1 flex min-w-0 items-center gap-1.5 group-hover/summary:opacity-0 group-focus-visible/summary:opacity-0 motion-safe:transition-opacity">
				<Icon
					className={cn(
						"size-3.5 shrink-0",
						busy(state) && "motion-safe:animate-spin",
					)}
					aria-hidden
				/>
				<span className="truncate">{label}</span>
			</span>
			<span className="col-start-1 row-start-1 flex min-w-0 items-center gap-1.5 opacity-0 group-hover/summary:opacity-100 group-focus-visible/summary:opacity-100 motion-safe:transition-opacity">
				<ActionIcon className="size-3.5 shrink-0" aria-hidden />
				<span className="truncate">{verb}</span>
			</span>
		</span>
	);
	const trigger = {
		...resourceEvents,
		"data-paper-resources": surface,
		"aria-label": `${label} ${verb}`,
		className: cn(
			"group/summary inline-flex min-w-0 cursor-pointer items-center rounded-(--radius-item) px-1.5 align-middle text-xs font-medium outline-none motion-safe:transition-colors",
			"hover:bg-brand-surface hover:text-brand-ink focus-visible:bg-brand-surface focus-visible:text-brand-ink focus-visible:ring-2 focus-visible:ring-brand-border aria-expanded:bg-brand-surface aria-expanded:text-brand-ink",
			complete ? "text-success-ink" : tone(state),
			surface === "card" ? "h-5 max-w-28" : "h-7 w-full",
		),
	};
	if (direct) {
		return (
			<button
				{...trigger}
				type="button"
				onClick={(event) => {
					event.stopPropagation();
					run(direct);
				}}
			>
				{summary}
			</button>
		);
	}
	return (
		<DropdownMenu modal={false}>
			<DropdownMenuTrigger {...trigger} type="button">
				{summary}
			</DropdownMenuTrigger>
			<DropdownMenuContent
				data-paper-resource-menu=""
				align="center"
				aria-label={t("resources.title")}
				className="w-max min-w-56 max-w-[min(22rem,calc(100vw-1rem))] motion-reduce:animate-none"
				{...resourceEvents}
			>
				{(["notes", "translation", "layout"] as const).map((key) => {
					const { label, action, icon: Glyph, detail } = items[key];
					const text = detail || label;
					const status = states[key];
					const StatusIcon = busy(status) ? LoaderCircle : Glyph;
					return (
						<Menu.Item
							key={key}
							disabled={!action}
							textValue={text}
							onSelect={() => {
								if (action) run(action);
							}}
							className="group/item flex min-h-9 cursor-pointer select-none items-center gap-2 rounded-(--radius-item) px-2.5 py-1.5 text-[13px] outline-none data-disabled:cursor-default data-highlighted:bg-brand-surface data-highlighted:text-brand-ink motion-safe:transition-colors"
						>
							<StatusIcon
								aria-hidden
								className={cn(
									"size-4 shrink-0",
									tone(status),
									"group-data-highlighted/item:text-brand-ink",
									busy(status) && "motion-safe:animate-spin",
								)}
							/>
							<span
								className={cn(
									"min-w-0 wrap-anywhere",
									detail && tone(status),
									"group-data-highlighted/item:text-brand-ink",
								)}
							>
								{text}
							</span>
							{action && (
								<span className="ml-auto inline-flex shrink-0 items-center gap-1 pl-2 text-xs font-medium text-brand-ink opacity-0 group-data-highlighted/item:opacity-100 [@media(hover:none)]:opacity-100 motion-safe:-translate-x-1 motion-safe:transition-[opacity,translate] motion-safe:duration-(--motion-duration-fast) motion-safe:group-data-highlighted/item:translate-x-0">
									{t(`resources.action.${action}`)}
									<ArrowRight className="size-3.5" aria-hidden />
								</span>
							)}
						</Menu.Item>
					);
				})}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
