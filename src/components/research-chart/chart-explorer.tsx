import {
	ArrowDownToLine,
	Calendar,
	ChartCandlestick,
	ChartColumn,
	ChartLine,
	ChartScatter,
	Hash,
	Link2,
	List,
	RotateCcw,
	Save,
	ToggleLeft,
	Type,
	X,
} from "lucide-react";
import { useState } from "react";
import { useDrag, useDrop } from "react-dnd";
import { useTranslation } from "react-i18next";
import { ChartPlot } from "@/components/research-chart/chart-plot";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	type ChartKind,
	chartAggregates,
	chartAxisRules,
	chartErrors,
	chartKinds,
	chartXFields,
	type TableChart,
} from "@/lib/research-chart/model";
import { missingChartFields } from "@/lib/research-chart/series";
import type { ResearchTable, TableField } from "@/lib/research-table/model";

const DRAG_TYPE = "research-chart-field";
type DragItem = { id: string };
type Channel = "x" | "y" | "series";
export type ExplorerSpec = Omit<TableChart, "id" | "title">;

const KIND_ICONS = {
	bar: ChartColumn,
	scatter: ChartScatter,
	line: ChartLine,
	box: ChartCandlestick,
} as const;

const FIELD_ICONS = {
	text: Type,
	number: Hash,
	boolean: ToggleLeft,
	date: Calendar,
	select: List,
	link: Link2,
} as const;

function initialSpec(table: ResearchTable): ExplorerSpec {
	const x =
		table.fields.find((field) => field.type !== "number") ?? table.fields[0];
	const y =
		table.fields.find((field) => field.type === "number") ?? table.fields[0];
	return {
		kind: "bar",
		x: x?.id ?? "",
		y: y?.id ?? "",
		aggregate: "mean",
		error: "sd",
	};
}

function accepts(
	table: ResearchTable,
	kind: ChartKind,
	channel: Channel,
	field: TableField,
): boolean {
	if (channel === "y") return field.type === "number";
	if (channel === "series")
		return (
			field.type === "text" ||
			field.type === "select" ||
			field.type === "boolean"
		);
	return chartXFields(table.fields, kind).some((item) => item.id === field.id);
}

function FieldChip({ field }: { field: TableField }) {
	const [{ dragging }, drag] = useDrag(
		() => ({
			type: DRAG_TYPE,
			item: { id: field.id },
			collect: (monitor) => ({ dragging: monitor.isDragging() }),
		}),
		[field.id],
	);
	const Icon = FIELD_ICONS[field.type];
	return (
		<div
			ref={(node) => {
				drag(node);
			}}
			className={`flex cursor-grab items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-sm active:cursor-grabbing ${dragging ? "opacity-40" : ""}`}
		>
			<Icon className="size-3.5 shrink-0 text-muted-foreground" />
			<span className="truncate">
				{field.name}
				{field.unit ? (
					<span className="text-muted-foreground"> ({field.unit})</span>
				) : null}
			</span>
		</div>
	);
}

function Shelf({
	table,
	spec,
	channel,
	label,
	onAssign,
	onClear,
}: {
	table: ResearchTable;
	spec: ExplorerSpec;
	channel: Channel;
	label: string;
	onAssign: (channel: Channel, id: string) => void;
	onClear: (channel: Channel) => void;
}) {
	const { t } = useTranslation("editor");
	const [{ over, canDrop }, drop] = useDrop(
		() => ({
			accept: DRAG_TYPE,
			canDrop: (item: DragItem) => {
				const field = table.fields.find((entry) => entry.id === item.id);
				return !!field && accepts(table, spec.kind, channel, field);
			},
			drop: (item: DragItem) => onAssign(channel, item.id),
			collect: (monitor) => ({
				over: monitor.isOver(),
				canDrop: monitor.canDrop(),
			}),
		}),
		[table, spec.kind, channel],
	);
	const id = channel === "series" ? spec.series : spec[channel];
	const field = table.fields.find((entry) => entry.id === id);
	return (
		<div className="grid gap-1">
			<span className="text-xs text-muted-foreground">{label}</span>
			<div
				ref={(node) => {
					drop(node);
				}}
				className={`flex h-9 items-center gap-1 rounded-md border border-dashed px-2 ${
					over
						? canDrop
							? "border-brand bg-accent"
							: "border-destructive"
						: "border-border"
				}`}
			>
				{field ? (
					<>
						<span className="min-w-0 flex-1 truncate text-sm">
							{field.name}
						</span>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={t("researchChart.clearField")}
							onClick={() => onClear(channel)}
						>
							<X />
						</Button>
					</>
				) : (
					<ArrowDownToLine className="mx-auto size-4 text-muted-foreground" />
				)}
			</div>
		</div>
	);
}

/** Free drag-and-drop exploration; saving turns the spec into a stored chart. */
export function ChartExplorer({
	table,
	saveDisabled,
	onSave,
}: {
	table: ResearchTable;
	saveDisabled: boolean;
	onSave: (spec: ExplorerSpec) => void;
}) {
	const { t } = useTranslation("editor");
	const [spec, setSpec] = useState<ExplorerSpec>(() => initialSpec(table));
	const rules = chartAxisRules(spec.kind);
	const assign = (channel: Channel, id: string) => {
		const field = table.fields.find((entry) => entry.id === id);
		if (!field || !accepts(table, spec.kind, channel, field)) return;
		setSpec({ ...spec, [channel]: id });
	};
	const clear = (channel: Channel) =>
		setSpec({ ...spec, [channel]: undefined });
	const setKind = (kind: ChartKind) => {
		const allowed = chartXFields(table.fields, kind);
		const x = allowed.some((field) => field.id === spec.x)
			? spec.x
			: (allowed.find((field) => field.id !== spec.y)?.id ??
				allowed[0]?.id ??
				spec.x);
		setSpec({
			...spec,
			kind,
			x,
			series: chartAxisRules(kind).series ? spec.series : undefined,
		});
	};
	const preview: TableChart = { ...spec, id: "explorer", title: "" };
	return (
		<div className="rounded-lg border border-border">
			<div className="flex flex-col gap-3 p-3 md:flex-row">
				<div className="flex max-h-72 shrink-0 flex-col gap-1 overflow-y-auto pr-1 md:w-44">
					{table.fields.map((field) => (
						<FieldChip key={field.id} field={field} />
					))}
				</div>
				<div className="flex min-w-0 flex-1 flex-col gap-3">
					<div className="grid grid-cols-3 gap-2">
						<Shelf
							table={table}
							spec={spec}
							channel="x"
							label={t("researchChart.xAxis")}
							onAssign={assign}
							onClear={clear}
						/>
						<Shelf
							table={table}
							spec={spec}
							channel="y"
							label={t("researchChart.yAxis")}
							onAssign={assign}
							onClear={clear}
						/>
						{rules.series ? (
							<Shelf
								table={table}
								spec={spec}
								channel="series"
								label={t("researchChart.series")}
								onAssign={assign}
								onClear={clear}
							/>
						) : null}
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<div className="flex items-center gap-0.5">
							{chartKinds.map((kind) => {
								const Icon = KIND_ICONS[kind];
								return (
									<Button
										key={kind}
										variant={spec.kind === kind ? "secondary" : "ghost"}
										size="icon-sm"
										aria-label={t(`researchChart.kinds.${kind}`)}
										aria-pressed={spec.kind === kind}
										onClick={() => setKind(kind)}
									>
										<Icon />
									</Button>
								);
							})}
						</div>
						{rules.aggregate ? (
							<Select
								value={spec.aggregate}
								onValueChange={(aggregate) =>
									setSpec({
										...spec,
										aggregate: aggregate as TableChart["aggregate"],
									})
								}
							>
								<SelectTrigger
									size="sm"
									className="w-28"
									aria-label={t("researchChart.aggregate")}
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{chartAggregates.map((aggregate) => (
										<SelectItem key={aggregate} value={aggregate}>
											{t(`researchChart.aggregates.${aggregate}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : null}
						{rules.error ? (
							<Select
								value={spec.error}
								onValueChange={(error) =>
									setSpec({ ...spec, error: error as TableChart["error"] })
								}
							>
								<SelectTrigger
									size="sm"
									className="w-24"
									aria-label={t("researchChart.errorBar")}
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{chartErrors.map((error) => (
										<SelectItem key={error} value={error}>
											{t(`researchChart.errors.${error}`)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						) : null}
						<Button
							variant="ghost"
							size="icon-sm"
							className="ml-auto"
							aria-label={t("researchChart.reset")}
							onClick={() => setSpec(initialSpec(table))}
						>
							<RotateCcw />
						</Button>
					</div>
					<div className="rounded-md border border-border p-2">
						{missingChartFields(table, preview).length ? (
							<p className="py-8 text-center text-sm text-muted-foreground">
								{t("researchChart.missingField")}
							</p>
						) : (
							<ChartPlot table={table} chart={preview} />
						)}
					</div>
				</div>
			</div>
			<div className="flex justify-end border-t border-border p-2">
				<Button
					size="sm"
					disabled={
						saveDisabled || missingChartFields(table, preview).length > 0
					}
					onClick={() => onSave(spec)}
				>
					<Save />
					{t("researchChart.save")}
				</Button>
			</div>
		</div>
	);
}
