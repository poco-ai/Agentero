import { Compass, Pencil, Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChartExplorer } from "@/components/research-chart/chart-explorer";
import { ChartPlot } from "@/components/research-chart/chart-plot";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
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
	createChart,
	MAX_TABLE_CHARTS,
	type TableChart,
	upsertChart,
} from "@/lib/research-chart/model";
import { missingChartFields } from "@/lib/research-chart/series";
import type { ResearchTable } from "@/lib/research-table/model";
import { notifyError } from "@/lib/platform/notify";

function defaultTitle(table: ResearchTable, x: string, y: string): string {
	const name = (id: string) =>
		table.fields.find((field) => field.id === id)?.name ?? "";
	return `${name(y)} × ${name(x)}`;
}

export function ChartPanel({
	table,
	onChange,
}: {
	table: ResearchTable;
	onChange: (table: ResearchTable) => void;
}) {
	const { t } = useTranslation("editor");
	const formId = useId();
	const charts = table.charts ?? [];
	const [draft, setDraft] = useState<TableChart | null>(null);
	const [exploring, setExploring] = useState(false);
	const numberFields = table.fields.filter((field) => field.type === "number");
	const save = () => {
		if (!draft) return;
		const title = draft.title.trim();
		if (!title) {
			notifyError(t("researchChart.titleRequired"));
			return;
		}
		try {
			const next = upsertChart(table.charts, { ...draft, title });
			onChange({ ...table, charts: next });
			setDraft(null);
		} catch (error) {
			notifyError(error instanceof Error ? error.message : String(error));
		}
	};
	const startNew = () => {
		const x =
			table.fields.find((field) => field.type !== "number") ?? table.fields[0];
		const y = numberFields[0] ?? table.fields[0];
		if (!x || !y) return;
		setDraft(createChart(x.id, y.id, defaultTitle(table, x.id, y.id)));
	};
	const setKind = (kind: ChartKind) => {
		if (!draft) return;
		const allowed = chartXFields(table.fields, kind);
		const distinct = allowed.filter((field) => field.id !== draft.y);
		const x = allowed.some((field) => field.id === draft.x)
			? draft.x
			: (distinct[0]?.id ?? allowed[0]?.id ?? draft.x);
		const rules = chartAxisRules(kind);
		setDraft({
			...draft,
			kind,
			x,
			series: rules.series ? draft.series : undefined,
		});
	};
	const draftRules = draft ? chartAxisRules(draft.kind) : null;
	const xChoices = draft ? chartXFields(table.fields, draft.kind) : [];
	const seriesChoices = table.fields.filter(
		(field) =>
			field.type === "text" ||
			field.type === "select" ||
			field.type === "boolean",
	);
	return (
		<section
			aria-label={t("researchChart.title")}
			className="flex flex-col gap-3 border-b border-border px-4 py-3"
		>
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-sm font-medium">{t("researchChart.title")}</h3>
				<div className="flex items-center gap-1">
					<Button
						variant={exploring ? "secondary" : "ghost"}
						size="sm"
						aria-pressed={exploring}
						onClick={() => setExploring((value) => !value)}
						disabled={!numberFields.length}
					>
						<Compass />
						{t("researchChart.explore")}
					</Button>
					<Button
						variant="outline"
						size="sm"
						onClick={startNew}
						disabled={!numberFields.length || charts.length >= MAX_TABLE_CHARTS}
					>
						<Plus />
						{t("researchChart.add")}
					</Button>
				</div>
			</div>
			{exploring ? (
				<ChartExplorer
					table={table}
					saveDisabled={charts.length >= MAX_TABLE_CHARTS}
					onSave={(spec) => {
						const title = defaultTitle(table, spec.x, spec.y);
						try {
							const next = upsertChart(table.charts, {
								...createChart(spec.x, spec.y, title),
								...spec,
							});
							onChange({ ...table, charts: next });
							setExploring(false);
						} catch (error) {
							notifyError(
								error instanceof Error ? error.message : String(error),
							);
						}
					}}
				/>
			) : null}
			{!numberFields.length ? (
				<p className="text-sm text-muted-foreground">
					{t("researchChart.needNumber")}
				</p>
			) : null}
			{charts.length ? (
				<div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(280px,1fr))]">
					{charts.map((chart) => {
						const missing = missingChartFields(table, chart);
						return (
							<article
								key={chart.id}
								className="rounded-lg border border-border bg-card p-3"
							>
								<div className="mb-2 flex items-start justify-between gap-2">
									<h4 className="min-w-0 truncate text-sm font-medium">
										{chart.title}
									</h4>
									<div className="flex shrink-0 items-center">
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("researchChart.edit")}
											onClick={() => setDraft({ ...chart })}
										>
											<Pencil />
										</Button>
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={t("researchChart.remove")}
											onClick={() => {
												const next = (table.charts ?? []).filter(
													(item) => item.id !== chart.id,
												);
												onChange({
													...table,
													charts: next.length ? next : undefined,
												});
											}}
										>
											<Trash2 />
										</Button>
									</div>
								</div>
								{missing.length ? (
									<p className="py-8 text-center text-sm text-muted-foreground">
										{t("researchChart.missingField")}
									</p>
								) : (
									<ChartPlot table={table} chart={chart} />
								)}
							</article>
						);
					})}
				</div>
			) : null}
			<Dialog
				open={draft !== null}
				onOpenChange={(open) => {
					if (!open) setDraft(null);
				}}
			>
				<DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
					<DialogHeader>
						<DialogTitle>
							{charts.some((chart) => chart.id === draft?.id)
								? t("researchChart.edit")
								: t("researchChart.add")}
						</DialogTitle>
					</DialogHeader>
					{draft ? (
						<div className="grid gap-4 sm:grid-cols-[220px_1fr]">
							<div className="flex flex-col gap-3">
								<label
									className="grid gap-1 text-sm"
									htmlFor={`${formId}-title`}
								>
									{t("researchChart.name")}
									<Input
										id={`${formId}-title`}
										value={draft.title}
										onChange={(e) =>
											setDraft({ ...draft, title: e.target.value })
										}
									/>
								</label>
								<label
									className="grid gap-1 text-sm"
									htmlFor={`${formId}-kind`}
								>
									{t("researchChart.kindLabel")}
									<Select
										value={draft.kind}
										onValueChange={(kind) => setKind(kind as ChartKind)}
									>
										<SelectTrigger id={`${formId}-kind`} className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{chartKinds.map((kind) => (
												<SelectItem key={kind} value={kind}>
													{t(`researchChart.kinds.${kind}`)}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</label>
								<label className="grid gap-1 text-sm" htmlFor={`${formId}-x`}>
									{t("researchChart.xAxis")}
									<Select
										value={draft.x}
										onValueChange={(x) => setDraft({ ...draft, x })}
									>
										<SelectTrigger id={`${formId}-x`} className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{xChoices.map((field) => (
												<SelectItem key={field.id} value={field.id}>
													{field.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</label>
								<label className="grid gap-1 text-sm" htmlFor={`${formId}-y`}>
									{t("researchChart.yAxis")}
									<Select
										value={draft.y}
										onValueChange={(y) => setDraft({ ...draft, y })}
									>
										<SelectTrigger id={`${formId}-y`} className="w-full">
											<SelectValue />
										</SelectTrigger>
										<SelectContent>
											{numberFields.map((field) => (
												<SelectItem key={field.id} value={field.id}>
													{field.unit
														? `${field.name} (${field.unit})`
														: field.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</label>
								{draftRules?.series ? (
									<label
										className="grid gap-1 text-sm"
										htmlFor={`${formId}-series`}
									>
										{t("researchChart.series")}
										<Select
											value={draft.series ?? "__none__"}
											onValueChange={(series) =>
												setDraft({
													...draft,
													series: series === "__none__" ? undefined : series,
												})
											}
										>
											<SelectTrigger id={`${formId}-series`} className="w-full">
												<SelectValue />
											</SelectTrigger>
											<SelectContent>
												<SelectItem value="__none__">
													{t("researchChart.noSeries")}
												</SelectItem>
												{seriesChoices.map((field) => (
													<SelectItem key={field.id} value={field.id}>
														{field.name}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
									</label>
								) : null}
								{draftRules?.aggregate ? (
									<label
										className="grid gap-1 text-sm"
										htmlFor={`${formId}-aggregate`}
									>
										{t("researchChart.aggregate")}
										<Select
											value={draft.aggregate}
											onValueChange={(aggregate) =>
												setDraft({
													...draft,
													aggregate: aggregate as TableChart["aggregate"],
												})
											}
										>
											<SelectTrigger
												id={`${formId}-aggregate`}
												className="w-full"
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
									</label>
								) : null}
								{draftRules?.error ? (
									<label
										className="grid gap-1 text-sm"
										htmlFor={`${formId}-error`}
									>
										{t("researchChart.errorBar")}
										<Select
											value={draft.error}
											onValueChange={(error) =>
												setDraft({
													...draft,
													error: error as TableChart["error"],
												})
											}
										>
											<SelectTrigger id={`${formId}-error`} className="w-full">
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
									</label>
								) : null}
							</div>
							<div className="min-w-0 rounded-lg border border-border p-3">
								{missingChartFields(table, draft).length ? (
									<p className="py-8 text-center text-sm text-muted-foreground">
										{t("researchChart.missingField")}
									</p>
								) : (
									<ChartPlot table={table} chart={draft} />
								)}
							</div>
						</div>
					) : null}
					<DialogFooter>
						<Button variant="outline" onClick={() => setDraft(null)}>
							{t("researchTable.cancel")}
						</Button>
						<Button onClick={save}>{t("researchChart.save")}</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}
