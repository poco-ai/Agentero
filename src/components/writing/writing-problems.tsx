/**
 * Problems from the editor and from the last compile, in one place.
 * One alert entry opens the findings card; the card footer opens the full
 * build log (same findings, raw text on the right). The entry turns red while
 * there are errors, which is how a failed compile is reported here.
 */

import {
	FileText,
	MessageSquarePlus,
	Square,
	TriangleAlert,
} from "lucide-react";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import {
	FILE_TREE_ROW_SELECTED_STATE,
	FILE_TREE_ROW_STATE,
} from "@/components/sidebar/tree-row-styles";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import {
	type EditorDiagnostic,
	SEVERITY_META,
} from "@/components/viewer/text-editor-lint-footer";
import { useVaultStore } from "@/hooks/use-app-stores";
import { useCitationAuditSnapshot } from "@/hooks/use-writing-citation-audit";
import {
	createSelectionContext,
	pinSelection,
} from "@/lib/agent/selection-store";
import { basenameOf, normalizePath } from "@/lib/core/path";
import { cn } from "@/lib/core/utils";
import { cancelTask } from "@/lib/jobs/tasks";
import { type TexBuildSnapshot, texBuildStore } from "@/lib/tex/build-state";
import { sortBySeverity } from "@/lib/tex/editor-diagnostic";
import {
	editorLintStore,
	pendingEditorLineJump,
} from "@/lib/tex/editor-lint-bridge";
import {
	compileFailureHeadline,
	type LogProblem,
	parseLatexLog,
	resolveLogProblemPath,
} from "@/lib/tex/log-problems";
import {
	readTexBuffers,
	subscribeTexBuffers,
	texBufferVersion,
} from "@/lib/tex/project-index";
import { type TexRequirement, texRequirements } from "@/lib/tex/requirements";
import { joinVaultPath } from "@/lib/vault/path";
import { presentAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { navigateTexSource } from "@/lib/workspace/tex/editor-navigation";
import {
	isUnconfirmedEntry,
	structureFindingMessage,
} from "@/lib/writing/citation-audit";
import { manuscriptDir } from "@/lib/writing/session";

type Row = {
	key: string;
	severity: "error" | "warning" | "info";
	message: string;
	where: string;
	logLine: number | null;
	sourcePath: string;
	line?: number;
	/** From the build log: pin the Agent reference as a build-log quote. */
	buildLog?: { detail?: string };
	jump: () => void;
};

export function WritingProblems({ rootFile }: { rootFile: string }) {
	const { t } = useTranslation(["latexBuild", "viewer", "sidebar"]);
	const key = normalizePath(rootFile);
	const snapshot = useStore(texBuildStore, (state) => state.byRoot[key]);
	const lint = useStore(editorLintStore, (state) => state.current);
	const [open, setOpen] = useState(false);
	const [listOpen, setListOpen] = useState(false);
	const [selected, setSelected] = useState<string | null>(null);
	const logRef = useRef<HTMLTextAreaElement>(null);
	const logText = snapshot?.logs.join("\n") ?? "";
	const bufferVersion = useSyncExternalStore(
		subscribeTexBuffers,
		texBufferVersion,
	);
	const compileProblems = useMemo(() => parseLatexLog(logText), [logText]);
	// bufferVersion is the open-buffer generation; readTexBuffers() is not a stable snapshot.
	// biome-ignore lint/correctness/useExhaustiveDependencies: bufferVersion is the re-scan signal
	const requirementRows = useMemo(() => {
		const dir = normalizePath(manuscriptDir(rootFile));
		const root = normalizePath(rootFile);
		const rows: Row[] = [];
		for (const [path, source] of readTexBuffers()) {
			const file = normalizePath(path);
			if (file !== root && !file.startsWith(`${dir}/`)) continue;
			for (const requirement of texRequirements(source))
				rows.push(
					requirementRow(
						path,
						requirement,
						requirementMessage(t, requirement.id),
					),
				);
		}
		return rows;
	}, [bufferVersion, rootFile, t]);
	const auditRows = useAuditRows(rootFile);
	const rows = useMemo(() => {
		const collected: Row[] = [
			...(lint && normalizePath(lint.path) === key
				? lint.diagnostics
						.filter((diagnostic) => diagnostic.source !== "citation-audit")
						.map((diagnostic) => editorRow(diagnostic, lint.path, lint.jump))
				: []),
			...requirementRows,
			...auditRows,
			...compileProblems.map((problem) => compileRow(problem, rootFile)),
			...(snapshot?.status === "failed" &&
			!compileProblems.some((problem) => problem.severity === "error")
				? [
						buildFailureRow(
							snapshot,
							rootFile,
							t("sidebar:fileTree.compileFailed"),
						),
					]
				: []),
		];
		// Errors (red) lead the card and the build-log list; the sort is stable,
		// so each severity keeps its original order.
		return sortBySeverity(collected);
	}, [
		auditRows,
		compileProblems,
		key,
		lint,
		requirementRows,
		rootFile,
		snapshot,
		t,
	]);
	const counts = { error: 0, warning: 0, info: 0 };
	for (const row of rows) counts[row.severity] += 1;
	const shown = (["error", "warning", "info"] as const).filter(
		(severity) => counts[severity] > 0,
	);
	// Colour the icon itself, not the ghost button: the button's hover / open
	// state repaints its text to foreground, which would turn a red alert white.
	const tone =
		counts.error > 0
			? "text-destructive"
			: counts.warning > 0
				? "text-amber-600 dark:text-amber-500"
				: counts.info > 0
					? "text-sky-600 dark:text-sky-500"
					: "text-muted-foreground";

	// The row being inspected: the last one picked, else the first error, so the
	// dialog always shows which problem it is looking at.
	const activeRow =
		rows.find((row) => row.key === selected) ??
		rows.find((row) => row.severity === "error") ??
		rows[0];
	const errorRows = rows.filter((row) => row.severity === "error");

	function askAgent(row: Row) {
		const detail = row.buildLog?.detail?.trim();
		const selection = createSelectionContext({
			// The headline stays first so chips and the sent message read as a
			// summary; the raw tail rides along as the Agent's evidence.
			text: detail ? `${row.message}\n\n${detail}` : row.message,
			sourcePath: row.sourcePath,
			origin: "markdown",
			...(row.buildLog
				? {
						surface: "build-log" as const,
						sourceTitle: `${t("log")} · ${basenameOf(rootFile)}`,
					}
				: {}),
			lineFrom: row.line,
			lineTo: row.line,
			comment: t("askAgentPrompt"),
		});
		if (!selection) return;
		pinSelection(selection);
		presentAgentComposer();
	}

	function askAgentAll(problems: Row[]) {
		// One reference for the whole failed build: the count heads the chip,
		// then every error, then the distinct raw tails as evidence.
		const details = [
			...new Set(
				problems
					.map((row) => row.buildLog?.detail?.trim())
					.filter((detail): detail is string => Boolean(detail)),
			),
		];
		const selection = createSelectionContext({
			text: [
				t("fixAllSummary", { count: problems.length }),
				problems.map((row) => `- ${row.message}`).join("\n"),
				...details,
			].join("\n\n"),
			sourcePath: rootFile,
			origin: "markdown",
			surface: "build-log",
			sourceTitle: `${t("log")} · ${basenameOf(rootFile)}`,
			comment: t("askAgentAllPrompt"),
		});
		if (!selection) return;
		pinSelection(selection);
		presentAgentComposer();
	}

	function focusLog(row: Row) {
		setSelected(row.key);
		setListOpen(false);
		setOpen(true);
		const line = row.logLine;
		if (line == null) return;
		requestAnimationFrame(() => {
			const node = logRef.current;
			if (!node) return;
			const height = 16;
			node.scrollTop = Math.max(0, line * height - height * 2);
		});
	}

	return (
		<>
			<Popover open={listOpen} onOpenChange={setListOpen}>
				<PopoverTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="shrink-0"
						aria-label={
							shown.length
								? shown
										.map((severity) =>
											t(`viewer:textEditor.${severity}Count`, {
												count: counts[severity],
											}),
										)
										.join(", ")
								: t("problems")
						}
						title={t("problems")}
					>
						<TriangleAlert aria-hidden className={tone} />
					</Button>
				</PopoverTrigger>
				<PopoverContent align="start" className="w-80 gap-1 p-1.5">
					{rows.length === 0 ? (
						<p className="text-muted-foreground px-2 py-1.5 text-xs">
							{t("noProblems")}
						</p>
					) : (
						rows.slice(0, 8).map((row) => {
							const { Icon, iconClasses } = SEVERITY_META[row.severity];
							return (
								<div
									key={row.key}
									className="flex items-start gap-1 rounded px-1 py-1 hover:bg-muted"
								>
									<button
										type="button"
										className="flex min-w-0 flex-1 items-start gap-2 px-1 py-0.5 text-left"
										onClick={() => {
											row.jump();
											focusLog(row);
										}}
									>
										<Icon
											className={cn("mt-0.5 size-3.5 shrink-0", iconClasses)}
											aria-hidden
										/>
										<span
											className="line-clamp-2 min-w-0 flex-1 break-words text-xs leading-snug"
											title={row.message}
										>
											{row.message}
										</span>
										{row.where ? (
											<span className="min-w-6 shrink-0 text-right font-mono text-[0.65rem] text-muted-foreground">
												{row.where}
											</span>
										) : null}
									</button>
								</div>
							);
						})
					)}
					<button
						type="button"
						className="text-muted-foreground hover:text-foreground mt-0.5 flex w-full items-center gap-2 rounded border-t border-border px-2 py-1.5 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
						onClick={() => {
							setListOpen(false);
							setOpen(true);
						}}
					>
						<FileText className="size-3.5 shrink-0" aria-hidden />
						{t("log")}
					</button>
				</PopoverContent>
			</Popover>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent
					className="flex h-[70vh] flex-col gap-3 sm:max-w-4xl"
					aria-describedby={undefined}
				>
					<div className="flex items-center justify-between gap-3 pr-8">
						<DialogTitle>
							{t("log")} · {basenameOf(rootFile)}
						</DialogTitle>
						<div className="flex items-center gap-2">
							{errorRows.length > 0 ? (
								<Button
									type="button"
									variant="secondary"
									size="sm"
									onClick={() => {
										setOpen(false);
										askAgentAll(errorRows);
									}}
								>
									<MessageSquarePlus className="size-3.5" aria-hidden />
									{t("fixAllErrors")}
								</Button>
							) : null}
							{snapshot?.status === "running" && snapshot.jobId ? (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => {
										if (snapshot.jobId) cancelTask(snapshot.jobId);
									}}
								>
									<Square className="size-3.5" aria-hidden />
									{t("stop")}
								</Button>
							) : null}
						</div>
					</div>
					<div className="flex min-h-0 flex-1 gap-3">
						<div className="flex w-72 shrink-0 flex-col overflow-auto rounded-md border border-border">
							{rows.length === 0 ? (
								<p className="text-muted-foreground px-3 py-2 text-xs">
									{t("noProblems")}
								</p>
							) : (
								rows.map((row) => {
									const { Icon, iconClasses } = SEVERITY_META[row.severity];
									const active = activeRow?.key === row.key;
									return (
										<button
											key={row.key}
											type="button"
											aria-current={active ? "true" : undefined}
											className={cn(
												"flex w-full items-start gap-2 border-b border-border px-2 py-1.5 text-left last:border-b-0",
												FILE_TREE_ROW_STATE,
												active && FILE_TREE_ROW_SELECTED_STATE,
											)}
											onClick={() => {
												row.jump();
												focusLog(row);
											}}
										>
											<Icon
												className={cn("mt-0.5 size-3.5 shrink-0", iconClasses)}
												aria-hidden
											/>
											<span
												className="line-clamp-3 min-w-0 flex-1 break-words text-xs leading-snug"
												title={row.message}
											>
												{row.message}
											</span>
										</button>
									);
								})
							)}
						</div>
						<div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
							<textarea
								ref={logRef}
								readOnly
								aria-label={t("log")}
								spellCheck={false}
								className="min-h-0 min-w-0 flex-1 resize-none overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 font-mono text-xs leading-4 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
								value={logText || t("noLog")}
							/>
							{activeRow ? (
								<div className="flex shrink-0 items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5">
									<span
										className="min-w-0 truncate text-xs text-muted-foreground"
										title={activeRow.message}
									>
										{activeRow.message}
									</span>
									<Button
										type="button"
										variant="secondary"
										size="sm"
										className="shrink-0"
										onClick={() => {
											setOpen(false);
											askAgent(activeRow);
										}}
									>
										<MessageSquarePlus className="size-3.5" aria-hidden />
										{t("fixThisError")}
									</Button>
								</div>
							) : null}
						</div>
					</div>
				</DialogContent>
			</Dialog>
		</>
	);
}

function useAuditRows(rootFile: string): Row[] {
	const { t } = useTranslation("citationAudit");
	const vaultPath = useVaultStore((state) => state.vaultPath);
	const audit = useCitationAuditSnapshot(rootFile);

	return useMemo(() => {
		if (!vaultPath || !audit) return [];
		const absolute = (rel: string) => joinVaultPath(vaultPath, rel);
		const siteByKey = new Map<string, { path: string; line: number }>();
		for (const site of audit.entrySites) {
			const lower = site.key.toLowerCase();
			if (!siteByKey.has(lower)) siteByKey.set(lower, site);
		}
		const citationById = new Map(
			audit.citations.map((citation) => [citation.id, citation]),
		);

		const rows: Row[] = audit.structure.map((finding, index) => ({
			key: `audit:${finding.kind}:${finding.path}:${finding.line}:${finding.key}:${index}`,
			severity:
				finding.severity === "error" || finding.severity === "warning"
					? finding.severity
					: "info",
			message: structureFindingMessage(t, finding),
			where: `${basenameOf(finding.path)}:${finding.line}`,
			logLine: null,
			sourcePath: absolute(finding.path),
			line: finding.line,
			jump: () => navigateTexSource(absolute(finding.path), finding.line),
		}));

		for (const entry of audit.sidecar?.entries ?? []) {
			if (entry.status === "verified") continue;
			const citation = citationById.get(entry.citationId);
			const site = citation?.rawKey
				? siteByKey.get(citation.rawKey.toLowerCase())
				: undefined;
			if (!site) continue;
			const title =
				citation?.metadata.title ??
				citation?.rawKey ??
				citation?.display ??
				entry.citationId;
			const flagLabel = isUnconfirmedEntry(entry)
				? t("checkFlag.unconfirmed")
				: t(`checkFlag.${entry.status}`);
			rows.push({
				key: `audit:ref:${entry.citationId}`,
				severity: entry.status === "major" ? "error" : "warning",
				message: `${flagLabel} · ${title}`,
				where: `${basenameOf(site.path)}:${site.line}`,
				logLine: null,
				sourcePath: absolute(site.path),
				line: site.line,
				jump: () => navigateTexSource(absolute(site.path), site.line),
			});
		}

		for (const claim of audit.sidecar?.claims ?? []) {
			if (claim.verdict !== "contradicted" || !claim.path) continue;
			const path = absolute(claim.path);
			const line = claim.line ?? 1;
			rows.push({
				key: `audit:claim:${claim.claimId}`,
				severity: "error",
				message: `${t("claimVerdict.contradicted")} · ${claim.rationale ?? claim.sentence}`,
				where: `${basenameOf(claim.path)}:${line}`,
				logLine: null,
				sourcePath: path,
				line,
				jump: () => navigateTexSource(path, line),
			});
		}
		return rows;
	}, [audit, t, vaultPath]);
}

function editorRow(
	diagnostic: EditorDiagnostic,
	path: string,
	jump: (diagnostic: EditorDiagnostic) => void,
): Row {
	return {
		key: `editor:${diagnostic.from}:${diagnostic.to}:${diagnostic.message}`,
		severity: diagnostic.severity,
		message: diagnostic.message,
		where: `${diagnostic.line}:${diagnostic.column}`,
		logLine: null,
		sourcePath: path,
		line: diagnostic.line,
		jump: () => jump(diagnostic),
	};
}

/** A failed build whose log has no parsable error still gets one row. */
function buildFailureRow(
	snapshot: TexBuildSnapshot,
	rootFile: string,
	fallback: string,
): Row {
	// The Host reports the console tail, not a single message: keep it as the
	// Agent's evidence but show a one-line headline in the list.
	const detail = snapshot.diagnostics.find(
		(item) => item.severity === "error",
	)?.message;
	const headline = detail ? compileFailureHeadline(detail) : null;
	const message = headline ?? fallback;
	return {
		key: `build:${message}`,
		severity: "error",
		message,
		where: "",
		logLine: null,
		sourcePath: rootFile,
		jump: () => {},
		buildLog: detail ? { detail } : {},
	};
}

function requirementMessage(
	translate: ReturnType<typeof useTranslation<["latexBuild"]>>["t"],
	id: TexRequirement["id"],
): string {
	switch (id) {
		case "minted":
			return translate("requirement.minted");
		case "glossaries":
			return translate("requirement.glossaries");
		case "pythontex":
			return translate("requirement.pythontex");
		case "shellEscape":
			return translate("requirement.shellEscape");
	}
}

function requirementRow(
	path: string,
	requirement: TexRequirement,
	message: string,
): Row {
	return {
		key: `requirement:${normalizePath(path)}:${requirement.id}`,
		severity: "info",
		message,
		where: String(requirement.line),
		logLine: null,
		sourcePath: path,
		line: requirement.line,
		jump: () => navigateTexSource(path, requirement.line),
	};
}

function compileRow(problem: LogProblem, rootFile: string): Row {
	return {
		key: `log:${problem.logLine}:${problem.message}`,
		severity: problem.severity,
		message: problem.message,
		where: problem.line ? String(problem.line) : "",
		logLine: problem.logLine,
		sourcePath: resolveLogProblemPath(rootFile, problem.file),
		line: problem.line,
		buildLog: {},
		jump: () => jumpToCompileProblem(rootFile, problem),
	};
}

function jumpToCompileProblem(rootFile: string, problem: LogProblem) {
	if (!problem.line) return;
	const lint = editorLintStore.getState().current;
	const target = resolveLogProblemPath(rootFile, problem.file);
	if (
		lint &&
		target &&
		normalizePath(lint.path) === normalizePath(target) &&
		lint.jumpToLine
	) {
		lint.jumpToLine(problem.line);
		return;
	}
	if (!target) return;
	pendingEditorLineJump.setState({
		path: normalizePath(target),
		line: problem.line,
	});
	navigateTexSource(target, problem.line);
}
