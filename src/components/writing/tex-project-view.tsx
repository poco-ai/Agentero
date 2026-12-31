/** Source and compiled output share one workspace panel; neither can join a notes group alone. */
import {
	Check,
	CircleAlert,
	Code2,
	FileText,
	History,
	Images,
	ListChecks,
	Plus,
	RotateCcw,
	ScanEye,
	Square,
	WandSparkles,
	X,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
	Attachment,
	AttachmentAction,
	AttachmentContent,
	AttachmentDescription,
	AttachmentGroup,
	AttachmentMedia,
	AttachmentTitle,
	AttachmentTrigger,
} from "@/components/ui/attachment";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	CodeBlock,
	CodeBlockContent,
	CodeBlockCopyButton,
	CodeBlockHeader,
	CodeBlockTitle,
} from "@/components/ui/code-block";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
	Item,
	ItemContent,
	ItemDescription,
	ItemTitle,
} from "@/components/ui/item";
import { Marker, MarkerContent } from "@/components/ui/marker";
import { Message, MessageContent } from "@/components/ui/message";
import {
	MessageScroller,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerProvider,
	MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	Questionnaire,
	QuestionnaireChoice,
	QuestionnaireChoices,
	QuestionnaireItem,
	QuestionnaireSubmit,
	QuestionnaireTitle,
} from "@/components/ui/questionnaire";
import {
	ResizableGroup,
	ResizableHandle,
	ResizablePanel,
} from "@/components/ui/resizable";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@/components/ui/trace";
import { CitationAuditPanel } from "@/components/writing/audit/citation-audit-panel";
import {
	createWritingSelectionGroup,
	WritingSelectionGroupContext,
} from "@/components/writing/writing-selection-group";
import { useMethodFigure } from "@/hooks/use-method-figure";
import { usePersistedSplit } from "@/hooks/use-persisted-layout";
import { useTexRoot } from "@/hooks/use-tex-root";
import { useWritingCitationAudit } from "@/hooks/use-writing-citation-audit";
import { basenameOf } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { insertMethodFigure } from "@/lib/workspace/tex/method-figure";
import {
	type FigureFormat,
	formats,
	passesReview,
} from "@/lib/writing/method-figure/ledger";
import { ProjectPdf } from "./project-pdf";
import { WritingCloudBuildPreview } from "./writing-cloud-build";
import {
	useWritingCloudContext,
	WritingCloudProvider,
} from "./writing-cloud-context";
import { WritingPdfBar } from "./writing-pdf-bar";
import { WritingSyncButtons } from "./writing-sync-buttons";

export function TexProjectView({
	sourcePath,
	projectRoot,
	vaultPath,
	active,
	panelId,
	children,
}: {
	sourcePath: string;
	projectRoot: string;
	vaultPath: string;
	active: boolean;
	panelId: string;
	children: ReactNode;
}) {
	const root = useTexRoot(projectRoot) ?? projectRoot;
	const [live, setLive] = useState(false);
	const [cloud, setCloud] = useState(false);
	const [rightPane, setRightPane] = useState<"pdf" | "audit" | "figure">("pdf");
	const [auditMounted, setAuditMounted] = useState(false);
	useWritingCitationAudit(root, active, { resolvedRoot: true });
	const toggleAudit = () => {
		setAuditMounted(true);
		setRightPane((mode) => (mode === "audit" ? "pdf" : "audit"));
	};
	const { initialPrimaryPct, initialSecondaryPct, handleLayoutChanged } =
		usePersistedSplit("texSplitRatio", "project-source", 58);
	const [splitPosition, setSplitPosition] = useState(initialPrimaryPct);
	const selectionGroup = useMemo(createWritingSelectionGroup, []);
	const [figureMounted, setFigureMounted] = useState(false);
	const [zoomed, setZoomed] = useState<string>();
	const { t } = useTranslation("latexBuild", { keyPrefix: "figure" });
	const fig = useMethodFigure(vaultPath, root, sourcePath, figureMounted);
	const { studio, version, ledger, context, busy, permission } = fig;
	const review = version?.review;
	const rules = ledger?.requirements ?? [];
	const activeRules = rules.filter((r) => r.active);
	const isBest = version && version.id === ledger?.best;
	const versionName = (id: string | null | undefined) => `v${fig.number(id)}`;
	const archived = !!version && version.id !== ledger?.base;
	const insert = () =>
		studio.insert(async (changes, signal) => {
			await insertMethodFigure(vaultPath, root, changes, signal);
			if (!signal.aborted) {
				setLive(false);
				setRightPane("pdf");
			}
		});
	const authorApproved = isBest && ledger?.authorChoice === version?.id;
	const canGenerate =
		!!ledger && !!context.method.trim() && !!context.caption.trim();
	const findings = version && (
		<>
			{version.drift && <span>{t("drift")}</span>}
			{version.forgotten.length > 0 && (
				<span>
					{t("forgotten", {
						ids: version.forgotten.join(", "),
					})}
				</span>
			)}
			{version.missing.length > 0 && (
				<span>
					{t("missing", {
						ids: version.missing.join(", "),
					})}
				</span>
			)}
			{!!version.lostLabels?.length && (
				<span>
					{t("lostLabels", { labels: version.lostLabels.join(", ") })}
				</span>
			)}
			{Array.from(new Set(review?.issues)).map((issue) => (
				<span key={issue}>{issue}</span>
			))}
		</>
	);
	const previews = [
		{ key: "parent", url: fig.previous, name: versionName(version?.parent) },
		{
			key: "current",
			url: fig.preview,
			name: fig.stage ? t("candidate") : versionName(version?.id),
		},
	].filter((v) => v.url);
	const zoomDialog = fig.preview && (
		<Message>
			<MessageContent>
				<Dialog onOpenChange={() => setZoomed(undefined)}>
					<DialogTrigger asChild>
						<Button
							variant="outline"
							className="h-auto w-full cursor-zoom-in overflow-hidden bg-white p-1 hover:bg-white dark:bg-white dark:hover:bg-white"
						>
							<img
								src={fig.preview}
								className="max-h-[45vh] w-full object-contain"
								alt={t("zoom")}
							/>
						</Button>
					</DialogTrigger>
					<DialogContent className="max-h-[94vh] gap-2 overflow-auto sm:max-w-[94vw]">
						<DialogTitle>
							{fig.previous ? t("compare") : t("title")}
						</DialogTitle>
						<DialogDescription>{context.caption}</DialogDescription>
						<div
							className={cn(
								"grid gap-3",
								fig.previous && !zoomed && "lg:grid-cols-2",
							)}
						>
							{previews
								.filter((v) => !zoomed || zoomed === v.key)
								.map((v) => (
									<div key={v.key} className="min-w-0 space-y-1">
										<Marker variant="separator">{v.name}</Marker>
										<Button
											variant="ghost"
											className={cn(
												"h-auto w-full bg-white p-0 hover:bg-white dark:bg-white dark:hover:bg-white disabled:opacity-100",
												fig.previous &&
													(zoomed ? "cursor-zoom-out" : "cursor-zoom-in"),
											)}
											disabled={!fig.previous}
											aria-label={zoomed ? t("compare") : t("zoom")}
											onClick={() => setZoomed(zoomed ? undefined : v.key)}
										>
											<img
												src={v.url}
												className="max-h-[72vh] w-full object-contain"
												alt={v.key === "parent" ? t("parent") : t("title")}
											/>
										</Button>
									</div>
								))}
						</div>
					</DialogContent>
				</Dialog>
			</MessageContent>
		</Message>
	);
	const figurePane = rightPane === "figure" && (
		<>
			<MessageScrollerProvider defaultScrollPosition="start">
				<MessageScroller className="flex-1">
					<MessageScrollerViewport aria-label={t("title")}>
						<MessageScrollerContent className="gap-4 p-3">
							<MessageScrollerItem className="flex flex-col gap-3">
								{version && (
									<Marker className="flex-wrap">
										<History className="size-4" />
										<Select
											value={version.id}
											onValueChange={(view) => fig.set({ view })}
											disabled={busy}
										>
											<SelectTrigger
												size="sm"
												aria-label={t("versions")}
												className="max-w-[52%]"
											>
												<SelectValue>
													{versionName(version.id)} ·{" "}
													{isBest
														? t("best")
														: passesReview(version)
															? t("reviewed")
															: t("candidate")}
												</SelectValue>
											</SelectTrigger>
											<SelectContent className="max-w-80">
												{[...fig.versions].reverse().map((v) => (
													<SelectItem key={v.id} value={v.id}>
														{versionName(v.id)}{" "}
														{v.id === ledger?.best ? t("best") : ""} ·{" "}
														{v.request.slice(0, 38) || t("draft")}
													</SelectItem>
												))}
											</SelectContent>
										</Select>
										{fig.labels.length > 0 && (
											<Dialog open={fig.editing} onOpenChange={fig.setEditing}>
												<DialogTrigger asChild>
													<Button
														size="xs"
														variant="outline"
														disabled={busy || fig.stale}
													>
														{t("proof")}
													</Button>
												</DialogTrigger>
												<DialogContent className="max-h-[90vh] overflow-hidden sm:max-w-3xl">
													<DialogTitle>{t("proof")}</DialogTitle>
													<DialogDescription>
														{t("proofHint")}
													</DialogDescription>
													{fig.preview && (
														<img
															className="max-h-[32vh] w-full bg-white object-contain"
															src={fig.preview}
															alt={t("title")}
														/>
													)}
													<form
														className="flex min-h-0 flex-col gap-3"
														onSubmit={(event) => {
															event.preventDefault();
															const labels = new FormData(event.currentTarget)
																.getAll("label")
																.map(String);
															fig.setEditing(false);
															void studio.proofread(labels);
														}}
													>
														<div className="grid max-h-[32vh] gap-1 overflow-y-auto p-1 sm:grid-cols-2">
															{fig.labels.map(({ id, value }) => (
																<Input
																	key={id}
																	aria-label={value}
																	name="label"
																	maxLength={130}
																	required
																	defaultValue={value}
																/>
															))}
														</div>
														<Button
															size="sm"
															className="self-end"
															type="submit"
															disabled={busy || fig.stale}
														>
															{t("proofSave")}
														</Button>
													</form>
												</DialogContent>
											</Dialog>
										)}
										{archived && (
											<Button
												size="xs"
												variant="outline"
												disabled={busy}
												onClick={() => studio.restore(version.id)}
											>
												{t("restore")}
											</Button>
										)}
										{ledger?.best && !isBest && (
											<Button
												size="xs"
												variant="ghost"
												disabled={busy}
												onClick={() => studio.restore(ledger.best ?? "")}
											>
												<RotateCcw />
												{t("rollback", { version: versionName(ledger.best) })}
											</Button>
										)}
									</Marker>
								)}
								{version?.request && (
									<Message align="end">
										<Bubble variant="user">
											<BubbleContent className="line-clamp-3 whitespace-pre-line text-xs">
												{version.request}
											</BubbleContent>
										</Bubble>
									</Message>
								)}
								{zoomDialog}
								{version && (
									<>
										{fig.stale && (
											<Alert>
												<CircleAlert />
												<AlertDescription>{t("stale")}</AlertDescription>
											</Alert>
										)}
										{!passesReview(version) &&
											(authorApproved ? (
												<TraceCollapsible>
													<TraceCollapsibleTrigger>
														<TraceLine className="text-xs">
															<TraceIcon>
																<Check />
															</TraceIcon>
															<TraceTitle>{t("approved")}</TraceTitle>
														</TraceLine>
													</TraceCollapsibleTrigger>
													<TraceCollapsibleContent className="flex flex-col gap-1 text-xs">
														{findings}
													</TraceCollapsibleContent>
												</TraceCollapsible>
											) : (
												<Alert>
													<CircleAlert />
													<AlertDescription className="flex flex-col items-start gap-1">
														{!review
															? t("unreviewed")
															: ledger?.best
																? t("notBest")
																: t("needsReview")}
														{findings}
														<Button
															className="w-fit"
															variant="outline"
															size="xs"
															disabled={busy || fig.stale}
															onClick={() => studio.restore(version.id, true)}
														>
															{t("approve")}
														</Button>
													</AlertDescription>
												</Alert>
											))}
										{review && (
											<TraceLine className="flex-wrap text-xs">
												<TraceIcon>
													<ScanEye />
												</TraceIcon>
												<TraceTitle>{t("review")}</TraceTitle>
												<TraceDescription>
													{t("scores", review)}
												</TraceDescription>
											</TraceLine>
										)}
										<TraceCollapsible>
											<TraceCollapsibleTrigger>
												<TraceLine className="text-xs">
													<TraceIcon>
														<Code2 />
													</TraceIcon>
													<TraceTitle>
														{t("source")} · {t(version.format)}
													</TraceTitle>
												</TraceLine>
											</TraceCollapsibleTrigger>
											<TraceCollapsibleContent>
												<CodeBlock size="sm">
													<CodeBlockHeader>
														<CodeBlockTitle>{t(version.format)}</CodeBlockTitle>
														<CodeBlockCopyButton value={version.source} />
													</CodeBlockHeader>
													<CodeBlockContent wrap className="max-h-64 text-xs">
														{version.source}
													</CodeBlockContent>
												</CodeBlock>
											</TraceCollapsibleContent>
										</TraceCollapsible>
									</>
								)}
							</MessageScrollerItem>

							<MessageScrollerItem className="flex flex-col gap-3">
								{!version && (
									<Item variant="muted" size="sm">
										<ItemContent>
											<ItemTitle>{t("intro")}</ItemTitle>
											<ItemDescription>{t("introDetail")}</ItemDescription>
										</ItemContent>
									</Item>
								)}
								{fig.manuscript && (
									<Trace className="gap-3">
										<TraceCollapsible
											key={String(!!version)}
											defaultOpen={!version}
										>
											<TraceCollapsibleTrigger>
												<TraceLine>
													<TraceIcon>
														<FileText />
													</TraceIcon>
													<TraceTitle>{t("context")}</TraceTitle>
													<TraceDescription className="max-w-40 truncate text-xs">
														{fig.method !== undefined
															? t("custom")
															: `${basenameOf(fig.manuscript.path)} · L${fig.manuscript.line}`}
													</TraceDescription>
												</TraceLine>
											</TraceCollapsibleTrigger>
											<TraceCollapsibleContent className="flex flex-col gap-2 pl-2">
												<Textarea
													aria-label={t("method")}
													placeholder={t("method")}
													value={context.method}
													disabled={busy}
													onChange={(e) => fig.set({ method: e.target.value })}
													className="max-h-28 min-h-16 resize-y text-xs"
												/>
												{fig.method !== undefined && (
													<Button
														variant="link"
														className="self-start"
														size="xs"
														disabled={busy}
														onClick={() => fig.set({ method: undefined })}
													>
														{t("useLive")}
													</Button>
												)}
												<Select
													value={fig.target?.key ?? "new"}
													disabled={busy}
													onValueChange={(key) =>
														fig.set({ target: key === "new" ? "" : key })
													}
												>
													<SelectTrigger
														size="sm"
														className="w-full"
														aria-label={t("caption")}
													>
														<SelectValue />
													</SelectTrigger>
													<SelectContent className="max-w-96">
														<SelectItem value="new">{t("new")}</SelectItem>
														{fig.manuscript.targets
															.filter((row) => row.graphic)
															.map((row) => (
																<SelectItem key={row.key} value={row.key}>
																	{t("replace", {
																		file: basenameOf(row.path),
																		line: row.line,
																	})}{" "}
																	· {row.caption.slice(0, 60)}
																</SelectItem>
															))}
													</SelectContent>
												</Select>
												{fig.target ? (
													<ItemDescription
														className="line-clamp-4 select-text text-xs"
														title={context.caption}
													>
														{context.caption}
													</ItemDescription>
												) : (
													<Textarea
														disabled={busy}
														className="max-h-20 min-h-12 text-xs"
														placeholder={t("caption")}
														aria-label={t("caption")}
														value={fig.caption}
														onChange={(e) =>
															fig.set({ caption: e.target.value })
														}
													/>
												)}
											</TraceCollapsibleContent>
										</TraceCollapsible>
										<TraceCollapsible
											key={`refs-${!!version}`}
											defaultOpen={!version}
										>
											<TraceCollapsibleTrigger>
												<TraceLine>
													<TraceIcon>
														<Images />
													</TraceIcon>
													<TraceTitle>{t("references")}</TraceTitle>
													<TraceDescription>
														{fig.selected.length}/3
													</TraceDescription>
												</TraceLine>
											</TraceCollapsibleTrigger>
											<TraceCollapsibleContent className="flex flex-col gap-1 pl-2">
												<AttachmentGroup className="gap-2">
													{fig.selected.map((key) => {
														const ref = fig.refs.find((row) => row.key === key);
														const url = fig.previews[key];
														return (
															<Attachment
																className="max-w-48 flex-nowrap"
																size="sm"
																key={key}
																state={url ? "done" : "error"}
															>
																<AttachmentMedia>
																	{url && (
																		<img
																			src={url}
																			className="size-full bg-white object-contain"
																			alt=""
																		/>
																	)}
																</AttachmentMedia>
																<AttachmentContent>
																	<AttachmentTitle title={ref?.title}>
																		{ref?.title ?? t("missingRef")}
																	</AttachmentTitle>
																	<AttachmentDescription>
																		{ref?.venue} · {ref?.figure.id}
																	</AttachmentDescription>
																</AttachmentContent>
																{url && (
																	<Dialog>
																		<DialogTrigger asChild>
																			<AttachmentTrigger
																				aria-label={ref?.title}
																			/>
																		</DialogTrigger>
																		<DialogContent className="max-h-[94vh] overflow-auto sm:max-w-[82vw]">
																			<DialogTitle className="pr-6">
																				{ref?.title}
																			</DialogTitle>
																			<img
																				src={url}
																				className="max-h-[66vh] w-full bg-white object-contain"
																				alt={ref?.figure.id}
																			/>
																			<DialogDescription>
																				{ref?.figure.title}
																			</DialogDescription>
																		</DialogContent>
																	</Dialog>
																)}
																<AttachmentAction
																	className="relative z-20"
																	aria-label={t("remove")}
																	disabled={busy}
																	onClick={() =>
																		studio.chooseReferences(
																			fig.selected.filter((k) => k !== key),
																		)
																	}
																>
																	<X />
																</AttachmentAction>
															</Attachment>
														);
													})}
												</AttachmentGroup>
												<Popover>
													<PopoverTrigger asChild>
														<Button
															variant="outline"
															className="self-start"
															size="xs"
															disabled={busy}
														>
															<Plus />
															{t("choose")}
														</Button>
													</PopoverTrigger>
													<PopoverContent className="w-96 max-w-[90vw]">
														<Input
															value={fig.filter}
															aria-label={t("search")}
															placeholder={t("search")}
															onChange={(e) => fig.setFilter(e.target.value)}
														/>
														<div className="max-h-[45vh] space-y-1 overflow-auto">
															{fig.choices.length === 0 && (
																<ItemDescription>
																	{t("emptyPool")}
																</ItemDescription>
															)}
															{fig.choices.map((row) => {
																const chosen = fig.selected.includes(row.key);
																return (
																	<Item key={row.key} asChild size="xs">
																		<button
																			type="button"
																			aria-pressed={chosen}
																			className="flex-nowrap text-left hover:bg-muted disabled:opacity-50"
																			disabled={
																				busy ||
																				(!chosen && fig.selected.length >= 3)
																			}
																			onClick={() =>
																				studio.chooseReferences(
																					chosen
																						? fig.selected.filter(
																								(k) => k !== row.key,
																							)
																						: [...fig.selected, row.key],
																				)
																			}
																		>
																			<ItemContent>
																				<ItemTitle className="line-clamp-2 text-xs">
																					{row.title}
																				</ItemTitle>
																				<ItemDescription className="line-clamp-2 text-xs">
																					{row.venue} ·{" "}
																					{row.figure.title ?? row.figure.id}
																				</ItemDescription>
																			</ItemContent>
																			{chosen ? (
																				<Check className="size-4" />
																			) : (
																				<Plus className="size-4" />
																			)}
																		</button>
																	</Item>
																);
															})}
														</div>
													</PopoverContent>
												</Popover>
											</TraceCollapsibleContent>
										</TraceCollapsible>
										{!!rules.length && (
											<TraceCollapsible defaultOpen>
												<TraceCollapsibleTrigger>
													<TraceLine>
														<TraceIcon>
															<ListChecks />
														</TraceIcon>
														<TraceTitle>{t("ledger")}</TraceTitle>
														<TraceDescription>
															{activeRules.length}
														</TraceDescription>
													</TraceLine>
												</TraceCollapsibleTrigger>
												<TraceCollapsibleContent className="flex flex-col gap-2 pl-2">
													{rules.map((rule) => {
														const checked =
															version?.requirements.includes(rule.id) && review;
														const failed =
															version?.missing.includes(rule.id) ||
															version?.forgotten.includes(rule.id);
														return (
															<Marker
																key={rule.id}
																className="items-start text-xs"
															>
																<Checkbox
																	aria-label={rule.text}
																	disabled={busy}
																	checked={rule.active}
																	onCheckedChange={() =>
																		studio.toggleRule(rule.id)
																	}
																/>
																<MarkerContent
																	className={cn(
																		"flex-1",
																		rule.active
																			? "text-foreground"
																			: "line-through",
																	)}
																>
																	{rule.id}. {rule.text}
																</MarkerContent>
																{rule.active &&
																	checked &&
																	(failed ? (
																		<CircleAlert
																			aria-label={t("unmet")}
																			className="text-destructive"
																		/>
																	) : (
																		<Check
																			aria-label={t("met")}
																			className="text-brand-ink"
																		/>
																	))}
															</Marker>
														);
													})}
												</TraceCollapsibleContent>
											</TraceCollapsible>
										)}
									</Trace>
								)}
							</MessageScrollerItem>
						</MessageScrollerContent>
					</MessageScrollerViewport>
				</MessageScroller>
			</MessageScrollerProvider>

			<div className="flex max-h-[52%] min-w-0 shrink-0 flex-col gap-2 overflow-y-auto border-t p-3">
				{fig.error && (
					<Alert variant="destructive">
						<AlertDescription className="max-h-24 overflow-auto">
							{fig.error}
						</AlertDescription>
						<Button
							className="w-fit"
							disabled={busy}
							variant="ghost"
							size="xs"
							onClick={studio.reload}
						>
							{t("reload")}
						</Button>
					</Alert>
				)}
				{permission ? (
					<Questionnaire
						key={permission.requestId}
						items={[
							{
								name: "permission",
								required: true,
								choices: permission.options.map((o) => ({ value: o.optionId })),
							},
						]}
						onSubmit={(event) => {
							event.preventDefault();
							const id = new FormData(event.currentTarget).get("permission");
							if (typeof id === "string") void studio.respond(id);
						}}
					>
						<QuestionnaireItem name="permission" required>
							<QuestionnaireTitle>
								{permission.title} {permission.paths.join(", ")}
							</QuestionnaireTitle>
							<QuestionnaireChoices>
								{permission.options.map((o) => (
									<QuestionnaireChoice key={o.optionId} value={o.optionId}>
										{o.name}
									</QuestionnaireChoice>
								))}
							</QuestionnaireChoices>
						</QuestionnaireItem>
						<QuestionnaireSubmit>{t("respond")}</QuestionnaireSubmit>
					</Questionnaire>
				) : (
					<>
						{fig.stage ? (
							<TraceLine status="running" role="status">
								<TraceIcon>
									<Spinner />
								</TraceIcon>
								<TraceTitle>{t(fig.stage)}</TraceTitle>
								{fig.elapsed > 0 && (
									<TraceDescription className="tabular-nums text-xs">
										{t("elapsed", { count: fig.elapsed })}
									</TraceDescription>
								)}
							</TraceLine>
						) : (
							<Marker className="text-xs">
								{fig.base && (
									<MarkerContent>
										{t("base", { version: versionName(fig.base.id) })}
									</MarkerContent>
								)}
								<MarkerContent className="truncate">
									{fig.agents
										? t("agents", {
												artist: fig.agents.artist.name,
												critic: fig.agents.critic.name,
											})
										: t("noAgent")}
								</MarkerContent>
							</Marker>
						)}
						{!busy && (
							<Textarea
								aria-label={t("request")}
								placeholder={fig.base ? t("editPrompt") : t("firstPrompt")}
								className="max-h-32 min-h-16 resize-none"
								value={fig.request}
								onChange={(e) => fig.set({ request: e.target.value })}
								onKeyDown={(event) => {
									if (
										event.key === "Enter" &&
										(event.metaKey || event.ctrlKey) &&
										!event.nativeEvent.isComposing &&
										canGenerate
									) {
										event.preventDefault();
										void studio.generate();
									}
								}}
							/>
						)}
						<div className="flex flex-wrap items-center gap-1.5">
							<Select
								value={fig.format}
								disabled={busy}
								onValueChange={(format) =>
									fig.set({ format: format as FigureFormat })
								}
							>
								<SelectTrigger size="sm" aria-label={t("format")}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{(Object.keys(formats) as FigureFormat[]).map((value) => (
										<SelectItem key={value} value={value}>
											{t(value)}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<div className="flex-1" />
							{version && !busy && (
								<Button
									variant="outline"
									size="sm"
									onClick={insert}
									title={
										fig.target
											? t("replace", {
													file: basenameOf(fig.target.path),
													line: fig.target.line,
												})
											: t("new")
									}
									disabled={
										fig.stale ||
										!context.caption.trim() ||
										(!isBest && !passesReview(version))
									}
								>
									{fig.target ? t("update") : t("insert")}
								</Button>
							)}
							{busy ? (
								fig.stage !== "loading" &&
								fig.stage !== "inserting" &&
								fig.stage !== "saving" && (
									<Button size="sm" variant="outline" onClick={studio.cancel}>
										<Square />
										{t("stop")}
									</Button>
								)
							) : (
								<Button
									size="sm"
									disabled={!canGenerate}
									onClick={studio.generate}
								>
									<WandSparkles />
									{fig.base
										? fig.format === fig.base.format
											? t("edit")
											: t("convert")
										: t("create")}
								</Button>
							)}
						</div>
						{(!version || !context.caption.trim()) && !busy && (
							<ItemDescription className="line-clamp-none text-xs">
								{!context.caption.trim() ? t("captionNeeded") : t("privacy")}
							</ItemDescription>
						)}
					</>
				)}
			</div>
		</>
	);

	return (
		<WritingSelectionGroupContext.Provider value={selectionGroup}>
			<WritingCloudProvider vault={vaultPath} root={root}>
				<div className="relative min-h-0 min-w-0 flex-1">
					<ResizableGroup
						orientation="horizontal"
						className="h-full min-h-0"
						onLayoutChange={(layout) =>
							setSplitPosition(layout["project-source"] ?? initialPrimaryPct)
						}
						onLayoutChanged={handleLayoutChanged}
					>
						<ResizablePanel
							id="project-source"
							defaultSize={String(initialPrimaryPct)}
							minSize="24"
							className="flex min-h-0 min-w-0 flex-col"
						>
							{children}
						</ResizablePanel>
						<ResizableHandle className="z-30" />
						<ResizablePanel
							id="project-preview"
							defaultSize={String(initialSecondaryPct)}
							minSize="20"
							className="flex min-h-0 min-w-0 flex-col"
						>
							<WritingCloudBuildPreview
								sourcePath={sourcePath}
								rootFile={root}
								vaultPath={vaultPath}
								active={active}
								panelId={panelId}
								cloud={cloud}
								onCloudChange={setCloud}
								local={
									<>
										<div className="@container flex h-9 shrink-0 items-stretch border-b border-border bg-muted/70">
											<WritingPdfBar
												rootFile={root}
												livePreview={live}
												onLivePreviewChange={setLive}
												auditOpen={rightPane === "audit"}
												onToggleAudit={toggleAudit}
												figureOpen={rightPane === "figure"}
												onToggleFigure={() => {
													setFigureMounted(true);
													setRightPane((mode) =>
														mode === "figure" ? "pdf" : "figure",
													);
												}}
												manageSync={active}
											/>
										</div>
										<div
											className={cn(
												"min-h-0 flex-1",
												rightPane !== "pdf" && "hidden",
											)}
										>
											<ProjectPdf
												key={root}
												rootFile={root}
												vaultPath={vaultPath}
												livePreview={live}
												active={active && rightPane === "pdf"}
												instanceId={panelId}
											/>
										</div>
										{figurePane}
										{auditMounted ? (
											<div
												className={cn(
													"min-h-0 flex-1",
													rightPane !== "audit" && "hidden",
												)}
											>
												<CitationAuditPanel
													panelId={panelId}
													projectRoot={root}
												/>
											</div>
										) : null}
									</>
								}
							/>
						</ResizablePanel>
					</ResizableGroup>
					{!live && rightPane === "pdf" && (
						<LocalSyncButtons
							cloud={cloud}
							activeFile={sourcePath}
							position={splitPosition}
						/>
					)}
				</div>
			</WritingCloudProvider>
		</WritingSelectionGroupContext.Provider>
	);
}

function LocalSyncButtons({
	cloud,
	activeFile,
	position,
}: {
	cloud: boolean;
	activeFile: string;
	position: number;
}) {
	const { session, state } = useWritingCloudContext();
	return cloud && session && state ? null : (
		<WritingSyncButtons activeFile={activeFile} position={position} />
	);
}
