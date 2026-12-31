/** Source and compiled output share one workspace panel; neither can join a notes group alone. */
import {
	ArrowUp,
	Check,
	ChevronDown,
	CircleAlert,
	Code2,
	Columns2,
	FileText,
	History,
	ImagePlus,
	Images,
	KeyRound,
	Lasso,
	ListChecks,
	Minus,
	Plus,
	Redo2,
	RotateCcw,
	Scan,
	ScanEye,
	Square,
	Star,
	Trash2,
	Undo2,
	Upload,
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
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupTextarea,
} from "@/components/ui/input-group";
import {
	Item,
	ItemContent,
	ItemDescription,
	ItemMedia,
	ItemTitle,
} from "@/components/ui/item";
import { Label } from "@/components/ui/label";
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
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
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
	versionDescription,
} from "@/lib/writing/method-figure/ledger";
import {
	bounds,
	outline,
	regionThumbnail,
} from "@/lib/writing/method-figure/selection";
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
	const [compactFigure, setCompactFigure] = useState(false);
	const { t } = useTranslation("latexBuild", { keyPrefix: "figure" });
	const fig = useMethodFigure(vaultPath, root, sourcePath, figureMounted);
	const {
		studio,
		version,
		ledger,
		context,
		busy,
		permission,
		editor,
		regions,
	} = fig;
	const review = version?.review;
	const rules = ledger?.requirements ?? [];
	const best = ledger?.best;
	const { approved } = fig;
	const versionName = (id: string | null | undefined) => `v${fig.number(id)}`;
	const [authorizeSend, setAuthorizeSend] = useState(false);
	const activeRegion =
		editor.active != null ? regions[editor.active] : undefined;
	const currentText = activeRegion?.note ?? fig.request;
	const canImport = /\.(png|jpg|jpeg|webp)$/i.test(
		fig.target?.graphic?.path ?? "",
	);
	const { create } = fig;
	const showRefs =
		!fig.image ||
		(create && (fig.model !== "moss" || (fig.plan && fig.agents)));
	const canEdit = !!fig.preview && !(busy && fig.stage !== "reviewing");
	const openEditor = () => {
		if (!canEdit) return;
		if (!fig.image || fig.fresh)
			fig.set({ format: "image", model: "senseNova", fresh: false });
		editor.setOpen(true);
	};
	const send = () => {
		if (!fig.canGenerate) return;
		setAuthorizeSend(true);
		void fig.send();
	};
	const insert = (confirmedId?: string) =>
		studio.insert(async (changes, signal) => {
			await insertMethodFigure(vaultPath, root, changes, signal);
			if (!signal.aborted) {
				editor.setOpen(false);
				setLive(false);
				setRightPane("pdf");
			}
		}, confirmedId);
	const publish = version && (
		<Button
			size="sm"
			variant="outline"
			disabled={busy || fig.stale || editor.compare || !!regions.length}
			title={
				regions.length
					? t("finishEdits")
					: fig.target
						? t("replace", {
								file: basenameOf(fig.target.path),
								line: fig.target.line,
							})
						: t("new")
			}
			onClick={() => {
				if (!context.caption.trim() && !fig.canAddCaption) {
					fig.setContextOpen(true);
					return;
				}
				if (!approved || !context.caption.trim()) {
					fig.setApprove(true);
					return;
				}
				void insert();
			}}
		>
			<FileText />
			{fig.target ? t("update") : t("insert")}
		</Button>
	);
	const findings = version && (
		<>
			{version.drift && <span>{t("drift")}</span>}
			{version.forgotten.length > 0 && (
				<span>{t("forgotten", { ids: version.forgotten.join(", ") })}</span>
			)}
			{version.missing.length > 0 && (
				<span>{t("missing", { ids: version.missing.join(", ") })}</span>
			)}
			{!!version.lostLabels?.length && (
				<span>
					{t("lostLabels", { labels: version.lostLabels.join(", ") })}
				</span>
			)}
			{Array.from(new Set(review?.issues)).map((issue) => (
				<div key={issue} className="flex items-start gap-2">
					<span className="flex-1 select-text">{issue}</span>
					{fig.reviewOpen && version.format === "image" && (
						<Button
							size="xs"
							variant="outline"
							disabled={!canEdit || busy}
							onClick={() => {
								fig.setReviewOpen(false);
								openEditor();
								const note = [currentText.trim(), issue]
									.filter(Boolean)
									.join("\n");
								if (activeRegion && !editor.compare)
									editor.change(note.slice(0, 2000));
								else
									fig.set({
										request: [fig.request.trim(), issue]
											.filter(Boolean)
											.join("\n")
											.slice(0, 5000),
									});
								editor.focus(editor.compare ? undefined : editor.active);
							}}
						>
							{t("useIssue")}
						</Button>
					)}
				</div>
			))}
		</>
	);
	const history = version && (
		<Popover open={fig.historyOpen} onOpenChange={fig.setHistoryOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					aria-label={t("versions")}
					disabled={busy}
					title={t("versions")}
				>
					<History />
					{versionName(version.id)}
					{version.id === best && <Star className="fill-current" />}
					<ChevronDown />
				</Button>
			</PopoverTrigger>
			<PopoverContent className="w-80 max-w-[90vw] gap-2">
				<Marker variant="border">{t("versions")}</Marker>
				<div className="max-h-[46vh] overflow-auto">
					{[...fig.versions].reverse().map((v, index) => (
						<Item size="xs" key={v.id} asChild>
							<button
								type="button"
								className="w-full flex-nowrap text-left hover:bg-muted"
								aria-pressed={version.id === v.id}
								onClick={() => {
									fig.setHistoryOpen(false);
									void studio.restore(v.id);
								}}
							>
								{(index < 8 || v.id === best) && (
									<ItemMedia
										variant="image"
										className="h-10! w-16! bg-white ring-1 ring-border [&_img]:object-contain!"
									>
										{fig.thumbs[v.id] ? (
											<img
												src={fig.thumbs[v.id] ?? undefined}
												alt=""
												draggable={false}
											/>
										) : (
											<Skeleton className="size-full" />
										)}
									</ItemMedia>
								)}
								<ItemContent>
									<ItemTitle>
										{versionName(v.id)}
										{fig.historyOpen && studio.hasDraft(v.id) && (
											<span className="text-xs text-muted-foreground">
												{t("unsent")}
											</span>
										)}
										{v.model && (
											<span className="text-xs text-muted-foreground">
												{t(v.model)}
											</span>
										)}
										{v.id === best && (
											<Star
												className="size-3 fill-current"
												aria-label={t("best")}
											/>
										)}
									</ItemTitle>
									<ItemDescription className="line-clamp-2 text-xs">
										{versionDescription(v) ||
											(v.parent ? t("redraw") : t("draft"))}
									</ItemDescription>
								</ItemContent>
								{v.id === version.id && <Check className="size-4" />}
							</button>
						</Item>
					))}
				</div>
				{best && best !== version.id && (
					<Button
						size="sm"
						variant="outline"
						onClick={() => {
							fig.setHistoryOpen(false);
							void studio.restore(best);
						}}
					>
						<RotateCcw />
						{t("rollback", { version: versionName(best) })}
					</Button>
				)}
				{(version.id !== best || !approved) && (
					<Button
						size="sm"
						variant="ghost"
						disabled={fig.stale}
						onClick={() => {
							fig.setHistoryOpen(false);
							void studio.restore(version.id, true);
						}}
					>
						<Star />
						{t("approve")}
					</Button>
				)}
			</PopoverContent>
		</Popover>
	);
	const issue = fig.error && (
		<Alert variant="destructive" className="flex items-center gap-2">
			<AlertDescription className="max-h-20 flex-1 overflow-auto text-xs">
				{fig.error}
			</AlertDescription>
			{fig.error === t("badKey") && (
				<Button
					size="xs"
					variant="outline"
					disabled={busy}
					onClick={() => {
						setAuthorizeSend(false);
						fig.setConnecting(true);
					}}
				>
					<KeyRound />
					{t("missingKey")}
				</Button>
			)}
			{fig.error === t("conflict") && (
				<Button
					size="xs"
					variant="outline"
					disabled={busy}
					onClick={studio.reload}
				>
					{t("reload")}
				</Button>
			)}
			<Button
				size="icon-xs"
				variant="ghost"
				aria-label={t("dismiss")}
				onClick={() => fig.set({ error: undefined })}
			>
				<X />
			</Button>
		</Alert>
	);
	const progress = fig.stage && (
		<TraceLine status="running" role="status" className="w-full text-xs">
			<TraceIcon>
				<Spinner />
			</TraceIcon>
			<TraceTitle>
				{fig.stage === "drawing" && fig.image
					? !create
						? t("editingPhoto")
						: t("generatingPhoto")
					: t(fig.stage)}
			</TraceTitle>
			<TraceDescription className="tabular-nums">
				{t("elapsed", { count: fig.elapsed })}
			</TraceDescription>
			{!["loading", "saving", "inserting"].includes(fig.stage) && (
				<Button
					variant="ghost"
					size="xs"
					className="ml-auto"
					onClick={studio.cancel}
				>
					<Square />
					{t("stop")}
				</Button>
			)}
		</TraceLine>
	);
	const captionInput = (
		<Textarea
			value={fig.caption}
			aria-label={t("caption")}
			placeholder={t("caption")}
			className="max-h-28"
			disabled={busy}
			onChange={(e) => fig.set({ caption: e.target.value })}
		/>
	);
	const contextDialog = (
		<Dialog open={fig.contextOpen} onOpenChange={fig.setContextOpen}>
			<DialogContent
				className={cn(
					"max-h-[86vh] overflow-auto",
					fig.stale && fig.preview ? "sm:max-w-5xl" : "sm:max-w-xl",
				)}
			>
				<DialogTitle>{t("context")}</DialogTitle>
				<DialogDescription>
					{fig.method !== undefined
						? t("custom")
						: fig.manuscript &&
							`${basenameOf(fig.manuscript.path)} · L${fig.manuscript.line}`}
				</DialogDescription>
				<div
					className={cn(
						"grid gap-4",
						fig.stale && fig.preview && "md:grid-cols-2",
					)}
				>
					{fig.stale && fig.preview && (
						<img
							alt={t("title")}
							className="my-auto max-h-[45vh] w-full rounded-md bg-white object-contain ring-1 ring-border"
							src={fig.preview}
						/>
					)}
					<div className="flex min-w-0 flex-col gap-3">
						<Select
							value={fig.missingTarget ? "" : (fig.target?.key ?? "new")}
							disabled={busy}
							onValueChange={(key) =>
								fig.set({ target: key === "new" ? "" : key })
							}
						>
							<SelectTrigger className="w-full" aria-label={t("caption")}>
								<SelectValue placeholder={t("chooseTarget")} />
							</SelectTrigger>
							<SelectContent className="max-w-lg">
								<SelectItem value="new">{t("new")}</SelectItem>
								{fig.manuscript?.targets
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
							<ItemDescription className="line-clamp-none select-text">
								{context.caption}
							</ItemDescription>
						) : (
							captionInput
						)}
						<Textarea
							aria-label={t("method")}
							placeholder={t("method")}
							value={context.method}
							disabled={busy}
							onChange={(e) => fig.set({ method: e.target.value })}
							className="max-h-64 min-h-32 resize-y text-xs"
						/>
					</div>
				</div>
				<div className="flex flex-wrap items-center justify-end gap-2">
					{fig.method !== undefined && (
						<Button
							size="sm"
							variant="ghost"
							onClick={studio.followManuscript}
							disabled={busy}
						>
							{t("useLive")}
						</Button>
					)}
					<Button
						size="sm"
						variant={fig.stale ? "outline" : "default"}
						onClick={() => fig.setContextOpen(false)}
					>
						{t("done")}
					</Button>
					{fig.stale && fig.preview && !fig.missingTarget && (
						<Button
							size="sm"
							disabled={busy || !context.caption.trim()}
							onClick={() => {
								fig.setContextOpen(false);
								void studio.verifyContext();
							}}
						>
							<Check />
							{t("keepImage")}
						</Button>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
	const reviewStatus = version && (
		<Button
			variant="ghost"
			size="xs"
			className="min-w-0 shrink text-muted-foreground"
			aria-label={t("review")}
			onClick={() => fig.setReviewOpen(true)}
		>
			{approved ? <Check /> : review ? <CircleAlert /> : <ScanEye />}
			<span className="truncate">
				{fig.verified && approved
					? t("verified")
					: approved
						? ledger?.authorChoice === version.id
							? t("best")
							: t("reviewed")
						: review
							? t("checkIssues")
							: t("review")}
			</span>
		</Button>
	);
	const details = version && (
		<Dialog open={fig.reviewOpen} onOpenChange={fig.setReviewOpen}>
			<DialogContent className="max-h-[88vh] overflow-auto sm:max-w-lg">
				<DialogTitle>
					{t("review")} · {versionName(version.id)}
				</DialogTitle>
				<DialogDescription>
					{review && (fig.verified || fig.stale) && t("priorScores")}
					{review ? t("scores", review) : t("unreviewed")}
				</DialogDescription>
				{fig.reviewError && (
					<ItemDescription className="line-clamp-3">
						{fig.reviewError}
					</ItemDescription>
				)}
				<Trace>
					<div className="flex flex-col gap-1 text-sm">{findings}</div>
					{rules.length > 0 && (
						<TraceCollapsible defaultOpen>
							<TraceCollapsibleTrigger>
								<TraceLine>
									<TraceIcon>
										<ListChecks />
									</TraceIcon>
									<TraceTitle>{t("ledger")}</TraceTitle>
									<TraceDescription>
										{rules.filter((r) => r.active).length}
									</TraceDescription>
								</TraceLine>
							</TraceCollapsibleTrigger>
							<TraceCollapsibleContent className="flex flex-col gap-2 py-1">
								{rules.map((r) => (
									<Marker key={r.id} className="items-start text-xs">
										<Checkbox
											aria-label={r.text}
											disabled={busy}
											checked={r.active}
											onCheckedChange={() => studio.toggleRule(r.id)}
										/>
										<MarkerContent
											className={cn(
												"flex-1",
												r.active ? "text-foreground" : "line-through",
											)}
										>
											{r.id}. {r.text}
										</MarkerContent>
										{r.active &&
											review &&
											version.requirements.includes(r.id) &&
											(version.missing.includes(r.id) ||
											version.forgotten.includes(r.id) ? (
												<CircleAlert
													aria-label={t("unmet")}
													className="text-destructive"
												/>
											) : (
												<Check aria-label={t("met")} />
											))}
									</Marker>
								))}
							</TraceCollapsibleContent>
						</TraceCollapsible>
					)}
					{version.brief && (
						<TraceCollapsible>
							<TraceCollapsibleTrigger>
								<TraceLine>
									<TraceIcon>
										<WandSparkles />
									</TraceIcon>
									<TraceTitle>{t("brief")}</TraceTitle>
									<TraceDescription>
										{version.model ? t(version.model) : ""}
									</TraceDescription>
								</TraceLine>
							</TraceCollapsibleTrigger>
							<TraceCollapsibleContent className="select-text text-xs leading-relaxed">
								{version.brief}
							</TraceCollapsibleContent>
						</TraceCollapsible>
					)}
					{version.format !== "image" && (
						<TraceCollapsible>
							<TraceCollapsibleTrigger>
								<TraceLine>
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
					)}
				</Trace>
				<div className="flex flex-wrap justify-end gap-2">
					{version.format === "image" && (
						<Button
							size="sm"
							variant="outline"
							disabled={busy || fig.stale}
							onClick={() => {
								fig.setReviewOpen(false);
								void studio.review();
							}}
						>
							<ScanEye />
							{t("runReview")}
						</Button>
					)}
					{!approved && (
						<Button
							size="sm"
							disabled={busy || fig.stale}
							onClick={() => {
								fig.setReviewOpen(false);
								void studio.restore(version.id, true);
							}}
						>
							{t("approve")}
						</Button>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
	const account = (
		<Dialog open={fig.connecting} onOpenChange={fig.setConnecting}>
			<DialogContent>
				<DialogTitle>{t("connect")}</DialogTitle>
				<DialogDescription>
					{t("keyHint")} {t("imageData")}
				</DialogDescription>
				<form
					className="flex flex-col gap-3"
					onSubmit={async (e) => {
						e.preventDefault();
						const data = new FormData(e.currentTarget);
						const key = String(data.get("key") ?? "").trim();
						if (!key || !(await studio.credential(key, data.has("remember"))))
							return;
						fig.setConnecting(false);
						if (authorizeSend) void studio.generate();
					}}
				>
					<Input
						required
						name="key"
						autoComplete="off"
						spellCheck={false}
						type="password"
						placeholder="SiliconFlow API Key"
						aria-label="SiliconFlow API Key"
					/>
					<Label className="flex items-center gap-2 text-xs">
						<Checkbox name="remember" />
						{t("remember")}
					</Label>
					{fig.error && (
						<ItemDescription className="text-destructive">
							{fig.error}
						</ItemDescription>
					)}
					<div className="flex justify-end gap-2">
						{fig.credential !== "missing" && (
							<Button
								type="button"
								variant="ghost"
								size="sm"
								onClick={async () => {
									if (await studio.credential("", false))
										fig.setConnecting(false);
								}}
							>
								{t("forget")}
							</Button>
						)}
						<Button type="submit" size="sm">
							{authorizeSend ? t("connectSend") : t("useKey")}
						</Button>
					</div>
				</form>
			</DialogContent>
		</Dialog>
	);
	const model = (
		<Popover open={fig.settings} onOpenChange={fig.setSettings}>
			<PopoverTrigger asChild>
				<Button
					variant="ghost"
					size="xs"
					disabled={busy}
					aria-label={t("format")}
					className="min-w-0 shrink"
				>
					<span className="truncate">
						{fig.image ? t(fig.model) : t(fig.format)}
					</span>
					<ChevronDown />
				</Button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-72 max-w-[88vw] gap-1 p-2">
				{(["senseNova", create ? "moss" : "qwenEdit", "external"] as const).map(
					(value) => (
						<Button
							key={value}
							size="sm"
							className="justify-start"
							variant="ghost"
							aria-pressed={fig.image && fig.model === value}
							onClick={() => {
								fig.set({ format: "image", model: value });
								fig.setSettings(false);
							}}
						>
							{t(value)}
							{fig.image && fig.model === value && (
								<Check className="ml-auto" />
							)}
						</Button>
					),
				)}
				{!editor.open && !regions.length && (
					<TraceCollapsible>
						<TraceCollapsibleTrigger className="m-2 text-xs">
							{t("otherFormats")}
						</TraceCollapsibleTrigger>
						<TraceCollapsibleContent className="grid grid-cols-2 gap-1 py-1">
							{(Object.keys(formats) as FigureFormat[])
								.filter((value) => value !== "image" && value !== "external")
								.map((format) => (
									<Button
										variant={fig.format === format ? "secondary" : "ghost"}
										size="xs"
										key={format}
										onClick={() => {
											fig.set({ format, fresh: false });
											fig.setSettings(false);
										}}
									>
										{t(format)}
									</Button>
								))}
						</TraceCollapsibleContent>
					</TraceCollapsible>
				)}
				<Separator className="my-1" />
				{create && fig.image && fig.agents && (
					<Label className="flex items-center gap-2 px-2 py-1 text-xs">
						<Checkbox
							checked={fig.plan}
							onCheckedChange={(value) => fig.set({ plan: !!value })}
						/>
						{t("planPrompt")}
					</Label>
				)}
				<Label className="flex items-center gap-2 px-2 py-1 text-xs">
					<Checkbox
						checked={fig.autoReview}
						disabled={!fig.image}
						onCheckedChange={(value) => fig.set({ autoReview: !!value })}
					/>
					{t("autoReview")}
				</Label>
				{fig.image && (fig.autoReview || (create && fig.plan)) && (
					<ItemDescription className="line-clamp-none px-2 py-1 text-xs">
						{t("agentData")}
					</ItemDescription>
				)}
				<Button
					variant="ghost"
					size="sm"
					className="justify-start"
					onClick={() => {
						fig.setSettings(false);
						setAuthorizeSend(false);
						fig.setConnecting(true);
					}}
				>
					<KeyRound />
					SiliconFlow ·{" "}
					{t(fig.credential === "missing" ? "missingKey" : fig.credential)}
				</Button>
			</PopoverContent>
		</Popover>
	);
	const references = showRefs && (
		<Popover open={fig.libraryOpen} onOpenChange={fig.setLibraryOpen}>
			<PopoverTrigger asChild>
				<Button
					variant="ghost"
					size="xs"
					title={t("choose")}
					aria-label={t("choose")}
					disabled={busy}
				>
					<Images />
					<span className="hidden @min-[380px]:inline">{t("references")}</span>
				</Button>
			</PopoverTrigger>
			<PopoverContent className="w-[30rem] max-w-[90vw]">
				<Marker>
					{t("references")} · {fig.selected.length}/3
				</Marker>
				<Input
					value={fig.filter}
					aria-label={t("search")}
					placeholder={t("search")}
					onChange={(e) => fig.setFilter(e.target.value)}
				/>
				<div
					className="max-h-[48vh] space-y-1 overflow-auto"
					onScroll={(e) => {
						const el = e.currentTarget;
						if (
							fig.hasMore &&
							el.scrollHeight - el.scrollTop - el.clientHeight < 72
						)
							fig.more(fig.limit + 6);
					}}
				>
					{fig.choices.length === 0 && (
						<ItemDescription>{t("emptyPool")}</ItemDescription>
					)}
					{fig.choices.map((row) => {
						const chosen = fig.selected.includes(row.key);
						return (
							<Item key={row.key} asChild size="xs">
								<button
									type="button"
									aria-pressed={chosen}
									className="w-full flex-nowrap text-left hover:bg-muted disabled:opacity-50 aria-pressed:bg-muted"
									disabled={busy || (!chosen && fig.selected.length >= 3)}
									onClick={() =>
										void studio.chooseReferences(
											chosen
												? fig.selected.filter((k) => k !== row.key)
												: [...fig.selected, row.key],
										)
									}
								>
									{fig.thumbs[row.key] === null && !fig.previews[row.key] ? (
										<ImagePlus className="mx-12 text-muted-foreground" />
									) : fig.thumbs[row.key] || fig.previews[row.key] ? (
										<img
											alt=""
											src={fig.thumbs[row.key] || fig.previews[row.key]}
											className="h-16 w-28 shrink-0 rounded-md bg-white object-contain ring-1 ring-border"
										/>
									) : (
										<Skeleton className="h-16 w-28 shrink-0 rounded-md" />
									)}
									<ItemContent>
										<ItemTitle className="line-clamp-2 text-xs">
											{row.title}
										</ItemTitle>
										<ItemDescription className="line-clamp-2 text-xs">
											{[row.venue, row.figure.title ?? row.figure.id]
												.filter(Boolean)
												.join(" · ")}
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
	);
	const selectedReferences = showRefs && fig.selected.length > 0 && (
		<AttachmentGroup className="w-full gap-2 px-2 pt-2">
			{fig.selected.map((key) => {
				const ref = fig.refs.find((r) => r.key === key);
				const url = fig.previews[key];
				return (
					<Attachment
						key={key}
						className="max-w-48 flex-nowrap"
						size="sm"
						state={url ? "done" : "error"}
					>
						<AttachmentMedia>
							{url && (
								<img
									className="size-full bg-white object-contain"
									src={url}
									alt=""
								/>
							)}
						</AttachmentMedia>
						<AttachmentContent>
							<AttachmentTitle title={ref?.title}>
								{ref?.title ?? t("missingRef")}
							</AttachmentTitle>
							<AttachmentDescription>
								{ref?.venue || ref?.figure.id}
							</AttachmentDescription>
						</AttachmentContent>
						{url && (
							<Dialog>
								<DialogTrigger asChild>
									<AttachmentTrigger aria-label={ref?.title} />
								</DialogTrigger>
								<DialogContent className="max-h-[94vh] overflow-auto sm:max-w-[82vw]">
									<DialogTitle className="pr-6">{ref?.title}</DialogTitle>
									<img
										src={url}
										className="max-h-[66vh] w-full bg-white object-contain"
										alt={ref?.figure.id}
									/>
									<DialogDescription>{ref?.figure.title}</DialogDescription>
								</DialogContent>
							</Dialog>
						)}
						<AttachmentAction
							className="relative z-20"
							aria-label={t("remove")}
							disabled={busy}
							onClick={() =>
								studio.chooseReferences(fig.selected.filter((k) => k !== key))
							}
						>
							<X />
						</AttachmentAction>
					</Attachment>
				);
			})}
		</AttachmentGroup>
	);
	const progressOrPrompt = (
		<div className="flex w-full min-w-0 flex-col gap-2">
			{issue}
			{fig.stale && (
				<Alert className="flex flex-wrap items-center gap-2">
					<CircleAlert />
					<AlertDescription className="min-w-28 flex-1 text-xs">
						{t(fig.missingTarget ? "chooseTarget" : "stale")}
					</AlertDescription>
					<Button
						size="xs"
						variant="outline"
						disabled={busy}
						onClick={() => fig.setContextOpen(true)}
					>
						{t("checkContext")}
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
					{!editor.open && progress}
					<InputGroup className="flex-col items-stretch overflow-hidden rounded-2xl bg-background shadow-xs has-disabled:opacity-100">
						{selectedReferences}
						{regions.length > 0 && (
							<InputGroupAddon
								ref={editor.tray}
								align="block-start"
								className="gap-1 overflow-x-auto pb-0 [&>*]:shrink-0"
							>
								{regions.map((r, i) => (
									<Attachment
										key={r.id}
										size="xs"
										className={cn(
											"min-w-0 max-w-44 flex-nowrap",
											editor.active === i && "border-primary/50 bg-accent",
										)}
									>
										{fig.preview && (
											<AttachmentMedia className="bg-white">
												<img
													src={fig.preview}
													alt=""
													draggable={false}
													className="absolute max-w-none"
													style={regionThumbnail(r, fig.ratio)}
												/>
											</AttachmentMedia>
										)}
										<AttachmentContent>
											<AttachmentTitle>
												{editor.active === i
													? t("region", { number: i + 1 })
													: `${i + 1} · ${r.note || t("addNote")}`}
											</AttachmentTitle>
										</AttachmentContent>
										<AttachmentTrigger
											aria-label={t("region", { number: i + 1 })}
											title={r.note}
											aria-pressed={editor.active === i}
											onClick={() => {
												if (!editor.open) openEditor();
												editor.visit(i);
											}}
										/>
										<AttachmentAction
											className="relative z-20"
											disabled={fig.locked}
											aria-label={t("removeRegion", { number: i + 1 })}
											onClick={() => editor.remove(i)}
										>
											<X />
										</AttachmentAction>
									</Attachment>
								))}
								{activeRegion && (regions.length > 1 || fig.request) && (
									<Button
										variant="ghost"
										size="xs"
										onClick={() => editor.focus()}
									>
										<span className="max-w-40 truncate">
											{fig.request || t("sharedNote")}
										</span>
									</Button>
								)}
							</InputGroupAddon>
						)}
						<InputGroupTextarea
							ref={editor.input}
							className={cn(
								"w-full px-3 text-sm",
								editor.open
									? "min-h-10 max-h-12 py-2"
									: "min-h-14 max-h-28 pt-3",
							)}
							aria-label={t("request")}
							maxLength={activeRegion ? 2000 : 5000}
							readOnly={fig.locked || editor.compare}
							value={currentText}
							placeholder={
								activeRegion
									? t("notePrompt", { number: (editor.active ?? 0) + 1 })
									: regions.length
										? t("moreNotes")
										: create
											? t("firstPrompt")
											: t(editor.open ? "editHint" : "editPrompt")
							}
							onChange={(e) =>
								activeRegion
									? editor.change(e.target.value)
									: fig.set({ request: e.target.value })
							}
							onPaste={(e) => {
								const file = e.clipboardData.files[0];
								if (
									!busy &&
									!editor.compare &&
									!regions.length &&
									file?.type.startsWith("image/")
								) {
									e.preventDefault();
									void fig.openImage(file);
								}
							}}
							onKeyDown={(e) => {
								if (
									e.key === "Enter" &&
									!e.shiftKey &&
									!e.nativeEvent.isComposing &&
									e.keyCode !== 229
								) {
									e.preventDefault();
									if (busy || e.repeat) return;
									const empty = regions.findIndex((r) => !r.note.trim());
									if (empty !== -1 && !fig.request.trim()) editor.visit(empty);
									else if (activeRegion && !e.metaKey && !e.ctrlKey)
										editor.focus();
									else send();
								}
							}}
						/>
						<InputGroupAddon align="block-end" className="gap-0.5">
							{!create && !editor.open && (
								<Button
									variant="ghost"
									size="icon-sm"
									aria-label={t("upload")}
									title={t("upload")}
									disabled={busy || !!regions.length}
									onClick={() => fig.openImage("picker")}
								>
									<Plus />
								</Button>
							)}
							{references}
							{busy && editor.open ? progress : model}
							{editor.open &&
								!busy &&
								!regions.length &&
								!!version?.regions?.length && (
									<Button size="xs" variant="ghost" onClick={editor.reuse}>
										<Scan /> {t("reuse")}
									</Button>
								)}
							<div className="flex-1" />
							{busy && editor.open ? null : create ? (
								<Button size="sm" disabled={!fig.canGenerate} onClick={send}>
									<WandSparkles />
									{fig.fresh ? t("redrawSend") : t("create")}
								</Button>
							) : (
								<Button
									size="icon"
									className="rounded-full"
									title={regions.length ? t("applyRegion") : t("sendEdit")}
									aria-label={regions.length ? t("applyRegion") : t("sendEdit")}
									disabled={!fig.canGenerate}
									onClick={send}
								>
									<ArrowUp />
								</Button>
							)}
						</InputGroupAddon>
					</InputGroup>
					{(!busy || fig.elapsed >= 60) && (
						<Marker className="justify-center text-center text-xs">
							<MarkerContent>
								{busy
									? t("slow")
									: !fig.image
										? t("privacy")
										: fig.model === "external"
											? t("externalData")
											: fig.fresh
												? t("freshHint")
												: create
													? t(
															showRefs && fig.selected.length && !fig.plan
																? "privacyRefs"
																: "privacyImage",
														)
													: regions.length
														? t("protected")
														: t("editingHint")}
								{!busy &&
									fig.image &&
									(fig.autoReview || (create && fig.plan)) && (
										<span className="ml-1" title={t("agentData")}>
											{t(fig.autoReview ? "reviewOn" : "planOn")}
										</span>
									)}
							</MarkerContent>
						</Marker>
					)}
				</>
			)}
		</div>
	);
	const { marks } = editor;
	const editorDialog = (
		<Dialog open={editor.open} onOpenChange={editor.setOpen}>
			<DialogContent
				className="flex h-[94vh] max-w-[96vw] flex-col gap-0 overflow-hidden bg-background p-0 sm:max-w-[96vw]"
				onKeyDown={editor.shortcut}
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					editor.input.current?.focus();
				}}
			>
				<DialogDescription className="sr-only">
					{t("editHint")}
				</DialogDescription>
				<div className="flex min-h-14 shrink-0 flex-wrap items-center gap-1 border-b px-3 py-1 pr-14">
					<DialogTitle className="sr-only">{t("editImage")}</DialogTitle>
					{history}
					{fig.previous && (
						<Button
							variant={editor.compare ? "secondary" : "ghost"}
							size="sm"
							aria-pressed={editor.compare}
							onClick={() => editor.setCompare(!editor.compare)}
						>
							<Columns2 />
							{t("compare")}
						</Button>
					)}
					<div className="order-last flex w-full flex-wrap items-center justify-center gap-1 lg:order-0 lg:w-auto lg:flex-1">
						<Button
							size="sm"
							variant={editor.tool === "box" ? "secondary" : "ghost"}
							aria-pressed={editor.tool === "box"}
							disabled={fig.locked || editor.compare}
							onClick={() => editor.setTool("box")}
						>
							<Scan />
							{t("box")}
						</Button>
						<Button
							size="sm"
							variant={editor.tool === "lasso" ? "secondary" : "ghost"}
							aria-pressed={editor.tool === "lasso"}
							disabled={fig.locked || editor.compare}
							onClick={() => editor.setTool("lasso")}
						>
							<Lasso />
							{t("lasso")}
						</Button>
						<Separator orientation="vertical" className="mx-1 h-4!" />
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("undo")}
							aria-label={t("undo")}
							disabled={fig.locked || !editor.canUndo}
							onClick={editor.undo}
						>
							<Undo2 />
						</Button>
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("redo")}
							aria-label={t("redo")}
							disabled={fig.locked || !editor.canRedo}
							onClick={editor.redo}
						>
							<Redo2 />
						</Button>
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("clear")}
							aria-label={t("clear")}
							disabled={fig.locked || editor.compare || !regions.length}
							onClick={() => editor.remove()}
						>
							<Trash2 />
						</Button>
						<Separator orientation="vertical" className="mx-1 h-4!" />
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("zoomOut")}
							aria-label={t("zoomOut")}
							disabled={editor.zoom <= 1}
							onClick={() => editor.setZoom(editor.zoom - 0.5)}
						>
							<Minus />
						</Button>
						<Button
							variant="ghost"
							size="xs"
							aria-label={t("fit")}
							title={t("fit")}
							onClick={() => editor.setZoom(1)}
						>
							{editor.zoom === 1 ? t("fit") : `${editor.zoom * 100}%`}
						</Button>
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("zoomIn")}
							aria-label={t("zoomIn")}
							disabled={editor.zoom >= 4}
							onClick={() => editor.setZoom(editor.zoom + 0.5)}
						>
							<Plus />
						</Button>
					</div>
					<div className="flex-1 lg:hidden" />
					{reviewStatus}
					{publish}
				</div>
				<div
					ref={editor.viewport}
					className="min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/40 p-4 [container-type:size]"
				>
					{fig.preview && (
						<div
							className="flex min-h-full min-w-full"
							style={{
								width: `${editor.zoom * 100}%`,
								height: `${editor.zoom * 100}%`,
							}}
						>
							<div
								className="relative m-auto shrink-0 bg-white shadow-sm ring-1 ring-border select-none"
								style={{
									width: `min(${100 * editor.zoom}cqw,${100 * editor.zoom * fig.ratio}cqh)`,
									aspectRatio: fig.ratio,
								}}
							>
								<img
									className="block size-full object-contain"
									alt={t("title")}
									draggable={false}
									src={fig.preview}
									onLoad={(e) =>
										fig.setRatio(
											e.currentTarget.naturalWidth /
												e.currentTarget.naturalHeight,
										)
									}
								/>
								{editor.compare ? (
									<>
										<img
											alt={t("parent")}
											draggable={false}
											src={fig.previous}
											className="absolute inset-0 size-full bg-white object-contain"
											style={{
												clipPath: `inset(0 ${100 - editor.split}% 0 0)`,
											}}
										/>
										<div
											className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-blue-600 ring-1 ring-white/70"
											style={{ left: `${editor.split}%` }}
										/>
										<Input
											type="range"
											min={0}
											max={100}
											step={0.1}
											value={editor.split}
											aria-label={t("wipe")}
											onChange={(e) => editor.setSplit(Number(e.target.value))}
											className="absolute inset-0 h-full w-full cursor-ew-resize p-0 opacity-0 focus-visible:opacity-10"
										/>
									</>
								) : (
									<>
										<svg
											role="img"
											aria-label={t("drawArea")}
											viewBox="0 0 1000 1000"
											preserveAspectRatio="none"
											className={cn(
												"absolute inset-0 size-full touch-none overflow-visible",
												fig.locked ? "cursor-wait" : "cursor-crosshair",
											)}
											{...editor.drawing}
										>
											<title>{t("drawArea")}</title>
											{marks.map((r, i) => (
												<polygon
													data-region={i}
													key={r.id}
													points={outline(r)
														.map((p) => `${p.x * 1000},${p.y * 1000}`)
														.join(" ")}
													fillRule="evenodd"
													fill="currentColor"
													fillOpacity={editor.active === i ? 0.14 : 0.07}
													className="cursor-move text-blue-600"
													stroke="currentColor"
													vectorEffect="non-scaling-stroke"
													strokeWidth={2}
													strokeDasharray={i === editor.active ? "" : "5 3"}
												/>
											))}
											{editor.active != null &&
												marks[editor.active]?.kind === "box" &&
												outline(marks[editor.active]).map((p, j) => (
													<circle
														key={["nw", "ne", "se", "sw"][j]}
														data-region={editor.active}
														data-corner={j}
														cx={p.x * 1000}
														cy={p.y * 1000}
														r={1}
														vectorEffect="non-scaling-stroke"
														stroke="currentColor"
														strokeWidth={8}
														fill="white"
														className={cn(
															"text-blue-600",
															j % 2
																? "cursor-nesw-resize"
																: "cursor-nwse-resize",
														)}
													/>
												))}
										</svg>
										{marks.slice(0, regions.length).map((region, i) => {
											const b = bounds(region.points);
											return (
												<Button
													key={region.id}
													aria-label={t("region", { number: i + 1 })}
													title={region.note || t("addNote")}
													size="icon-xs"
													className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full bg-blue-600 text-white ring-2 ring-white hover:bg-blue-700"
													style={{
														left: `clamp(0px, ${b.x * 100}% + 16px, 100%)`,
														top: `max(0px, ${b.y * 100}% - 11px)`,
													}}
													onClick={() => editor.visit(i)}
												>
													{i + 1}
												</Button>
											);
										})}
									</>
								)}
							</div>
						</div>
					)}
				</div>
				<div className="mx-auto flex h-45 max-h-[38vh] w-full max-w-3xl shrink-0 flex-col justify-center-safe overflow-y-auto px-4 py-2">
					{editor.compare ? (
						<div className="space-y-3 text-center">
							<div className="flex items-center gap-4 text-xs">
								<Button
									size="sm"
									variant="outline"
									onClick={() => editor.setSplit(100)}
								>
									{t("parent")} · {versionName(version?.parent)}
								</Button>
								<Input
									aria-label={t("wipe")}
									type="range"
									min={0}
									max={100}
									value={editor.split}
									onChange={(e) => editor.setSplit(Number(e.target.value))}
									className="cursor-ew-resize border-none p-0 shadow-none"
								/>
								<Button
									size="sm"
									variant="outline"
									onClick={() => editor.setSplit(0)}
								>
									{t("current")} · {versionName(version?.id)}
								</Button>
							</div>
							<div className="flex flex-wrap items-center justify-center gap-2">
								{version?.regions &&
									version.regions.length > 1 &&
									version.regions.map((region, i) => (
										<Button
											key={region.id}
											size="icon-xs"
											variant={editor.inspect === i ? "secondary" : "ghost"}
											aria-label={t("region", { number: i + 1 })}
											aria-pressed={editor.inspect === i}
											title={region.note}
											onClick={() => editor.compareAt(i)}
										>
											{i + 1}
										</Button>
									))}
								{version?.regions?.length &&
								version.parent &&
								!regions.length ? (
									<Button
										size="sm"
										variant="ghost"
										disabled={busy}
										onClick={() => void studio.retry()}
									>
										<RotateCcw />
										{t(
											studio.hasDraft(version.parent)
												? "resumeParent"
												: "retry",
										)}
									</Button>
								) : null}
								<Button size="sm" onClick={() => editor.setCompare(false)}>
									{t("showResult")}
								</Button>
							</div>
						</div>
					) : (
						editor.open && progressOrPrompt
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
	const proof = fig.labels.length > 0 && (
		<Dialog open={fig.editing} onOpenChange={fig.setEditing}>
			<DialogTrigger asChild>
				<Button size="xs" variant="outline" disabled={busy || fig.stale}>
					{t("proof")}
				</Button>
			</DialogTrigger>
			<DialogContent className="max-h-[90vh] overflow-hidden sm:max-w-3xl">
				<DialogTitle>{t("proof")}</DialogTitle>
				<DialogDescription>{t("proofHint")}</DialogDescription>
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
	);
	const figurePane = rightPane === "figure" && (
		<div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
			<div
				className={cn(
					"flex flex-wrap items-center gap-0.5 px-2 pt-2",
					compactFigure && "pr-12",
				)}
			>
				{!editor.open && history}
				<Button
					size="xs"
					variant="ghost"
					className="min-w-0 shrink text-muted-foreground"
					title={t("context")}
					aria-label={t("context")}
					onClick={() => fig.setContextOpen(true)}
					disabled={busy}
				>
					<FileText />
					<span className="hidden truncate @min-[380px]:inline">
						{fig.method !== undefined
							? t("custom")
							: fig.manuscript
								? basenameOf(fig.manuscript.path)
								: t("context")}
					</span>
				</Button>
				<div className="flex-1" />
				{publish}
			</div>
			<MessageScrollerProvider defaultScrollPosition="start">
				<MessageScroller className="flex-1">
					<MessageScrollerViewport aria-label={t("title")}>
						<MessageScrollerContent className="justify-center gap-2 p-3">
							<MessageScrollerItem className="flex flex-col gap-3">
								{!fig.preview && !version && !busy && (
									<Empty className="px-2">
										<EmptyHeader>
											<EmptyMedia
												variant="icon"
												className="size-11 rounded-2xl"
											>
												<ImagePlus className="size-6" />
											</EmptyMedia>
											<EmptyTitle className="text-base">
												{t("intro")}
											</EmptyTitle>
											<EmptyDescription className="max-w-72 text-xs">
												{t("introDetail")}
											</EmptyDescription>
										</EmptyHeader>
										<div className="flex flex-wrap justify-center gap-2">
											{canImport && (
												<Button
													variant="outline"
													size="sm"
													onClick={() => fig.openImage("project")}
												>
													<Scan />
													{t("openFigure")}
												</Button>
											)}
											<Button
												variant="outline"
												size="sm"
												onClick={() => fig.openImage("picker")}
											>
												<Upload />
												{t("upload")}
											</Button>
										</div>
									</Empty>
								)}
								{!fig.preview && (busy || version) && (
									<Skeleton className="aspect-video rounded-xl" />
								)}
								{fig.preview && (
									<Message>
										<MessageContent>
											{version?.model && versionDescription(version) && (
												<Message align="end">
													<Bubble variant="user">
														<BubbleContent className="line-clamp-2 whitespace-pre-line text-xs">
															{versionDescription(version)}
														</BubbleContent>
													</Bubble>
												</Message>
											)}
											<Button
												variant="outline"
												className="h-auto w-full cursor-zoom-in overflow-hidden rounded-xl bg-white p-0 hover:bg-white disabled:opacity-100 dark:bg-white dark:hover:bg-white"
												disabled={!canEdit}
												onClick={openEditor}
												aria-label={t("mark")}
											>
												<img
													draggable={false}
													src={fig.preview}
													alt={t("title")}
													className="max-h-[52vh] w-full object-contain"
													onLoad={(e) =>
														fig.setRatio(
															e.currentTarget.naturalWidth /
																e.currentTarget.naturalHeight,
														)
													}
												/>
											</Button>
											<div className="flex flex-wrap items-center gap-1">
												<Button
													variant="secondary"
													size="xs"
													disabled={!canEdit}
													onClick={openEditor}
												>
													<Scan />
													{t("mark")}
												</Button>
												{proof}
												{fig.image && !regions.length && (
													<Button
														variant="ghost"
														size="xs"
														disabled={busy}
														aria-pressed={fig.fresh}
														onClick={() =>
															fig.set({
																fresh: !fig.fresh,
																model:
																	fig.model === "qwenEdit" ||
																	fig.model === "moss"
																		? "senseNova"
																		: fig.model,
															})
														}
													>
														<RotateCcw />
														{fig.fresh ? t("keepEditing") : t("redraw")}
													</Button>
												)}
												{fig.previous && (
													<Button
														variant="ghost"
														size="xs"
														disabled={!canEdit}
														onClick={() => {
															openEditor();
															editor.setCompare(true);
														}}
													>
														<Columns2 />
														{t("compare")}
													</Button>
												)}
												<div className="flex-1" />
												{reviewStatus}
											</div>
											{version && best && best !== version.id && !approved && (
												<Button
													className="self-start"
													size="xs"
													variant="ghost"
													disabled={busy}
													onClick={() => studio.restore(best)}
												>
													<RotateCcw />
													{t("rollback", { version: versionName(best) })}
												</Button>
											)}
										</MessageContent>
									</Message>
								)}
							</MessageScrollerItem>
						</MessageScrollerContent>
					</MessageScrollerViewport>
				</MessageScroller>
			</MessageScrollerProvider>
			<div className="max-h-[49%] shrink-0 overflow-y-auto px-3 pb-3">
				{!editor.open && progressOrPrompt}
			</div>
			{editorDialog}
			{contextDialog}
			{details}
			{account}
			<Dialog open={fig.approve} onOpenChange={fig.setApprove}>
				<DialogContent>
					<DialogTitle>{t("confirmInsert")}</DialogTitle>
					<DialogDescription>
						{approved
							? t("caption")
							: review
								? t("needsReview")
								: t("unreviewed")}
					</DialogDescription>
					{fig.canAddCaption && captionInput}
					{!approved && (
						<div className="flex max-h-36 flex-col gap-1 overflow-y-auto text-xs">
							{findings}
						</div>
					)}
					<Button
						disabled={busy || fig.stale || !context.caption.trim()}
						onClick={() => {
							if (!version) return;
							fig.setApprove(false);
							void insert(version.id);
						}}
					>
						{approved ? t("insert") : t("approveInsert")}
					</Button>
				</DialogContent>
			</Dialog>
		</div>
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
							onResize={({ inPixels }) => {
								if (inPixels > 0) setCompactFigure(inPixels < 270);
							}}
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
										{compactFigure && figurePane ? (
											<Dialog
												open={active}
												onOpenChange={(open) => {
													if (!open) setRightPane("pdf");
												}}
											>
												<DialogContent className="flex h-[88vh] max-w-[94vw] flex-col overflow-hidden p-0 sm:max-w-2xl">
													<DialogTitle className="sr-only">
														{t("title")}
													</DialogTitle>
													<DialogDescription className="sr-only">
														{t("introDetail")}
													</DialogDescription>
													{figurePane}
												</DialogContent>
											</Dialog>
										) : (
											figurePane
										)}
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
