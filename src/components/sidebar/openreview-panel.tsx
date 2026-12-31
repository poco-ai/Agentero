import {
	ChevronRight,
	ExternalLink,
	FolderOpen,
	Languages,
	MessageSquare,
	RefreshCw,
	Square,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewChatButton } from "@/components/sidebar/openreview-chat";
import { OpenReviewGuide } from "@/components/sidebar/openreview-guide";
import { openReviewInSidebar } from "@/components/sidebar/openreview-link";
import { useOpenReviewTask } from "@/components/sidebar/use-openreview-task";
import { Button } from "@/components/ui/button";
import {
	commands,
	events,
	type OpenReviewAction,
	type OpenReviewForum,
	type OpenReviewNote,
	type OpenReviewResult,
} from "@/generated/bindings";
import { useSettings } from "@/hooks/use-app-stores";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import type { PaperMetadata } from "@/lib/paper";
import { openReviewPostHref } from "@/lib/paper/external-links";
import {
	openReviewThreads,
	REVIEW_FIELDS,
	shortOpenReviewScore,
} from "@/lib/paper/openreview";
import {
	paperForum,
	type ReviewProblem,
	type ReviewSummary,
	summarizeForum,
} from "@/lib/paper/openreview-discovery";
import { publishPaperReviews } from "@/lib/paper/openreview-index";
import { reviewFailure } from "@/lib/paper/openreview-lookup";
import {
	reviewPassages,
	translateReviewPassages,
} from "@/lib/paper/openreview-translation";
import { callCommand } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { supportsSidebarBrowser } from "@/lib/web-view/sidebar-browser-url";
import { revealFilePath } from "@/lib/workspace/file-path-actions";

type ReviewState = { url: string; paperKey: string } & (
	| { status: "loading" }
	| {
			verificationAtStart: number;
			status: ReviewProblem;
	  }
	| ({
			status: "ready";
			revision: number;
			refreshing?: boolean;
			refreshError?: "failed" | "rateLimited";
	  } & OpenReviewResult)
);

export type ReviewListener = (
	summary?: ReviewSummary,
	snapshot?: OpenReviewResult,
	problem?: ReviewProblem,
) => void;

export function useOpenReview(
	url: string | null,
	vaultPath: string | null,
	meta: PaperMetadata | null,
	preview?: OpenReviewResult,
	onResult?: ReviewListener,
) {
	// Two papers can share a forum, including across vaults. Never use a
	// logical paper ID as a filesystem path.
	const paperKey = `${vaultPath ?? ""}\0${meta?.path || meta?.id || ""}`;
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const [state, setState] = useState<ReviewState | null>(() =>
		url && preview?.forum.url === url
			? {
					url,
					paperKey,
					status: "ready",
					revision: 1,
					forum: preview.forum,
					cached: preview.cached,
					cachePath: preview.cachePath ?? null,
				}
			: null,
	);
	const [verification, setVerification] = useState(0);
	const current =
		state?.url === url && state.paperKey === paperKey ? state : null;

	// The browser can finish verification before an earlier request returns
	// its 403. Retry only a blocked request from before the new session.
	useTauriEvent(
		events.openreviewVerification,
		() => setVerification((v) => v + 1),
		{ scope: "window" },
	);
	const retry = useEffectEvent(() => void load());
	useEffect(() => {
		if (
			(current?.status === "verification" ||
				current?.status === "accessRequired") &&
			current.verificationAtStart < verification
		)
			retry();
	}, [current, verification]);

	useEffect(() => {
		setState((previous) =>
			previous?.url === url && previous.paperKey === paperKey ? previous : null,
		);
	}, [url, paperKey]);

	const indexResult = useEffectEvent((result: ReviewState | null) => {
		if (!result || result.status === "loading") return;
		const libraryPaper =
			vaultPath &&
			meta &&
			!isRemoteVaultHandle(vaultPath) &&
			paperForum(meta) === result.url;
		if (result.status !== "ready") {
			if (libraryPaper)
				publishPaperReviews(vaultPath, meta, { problem: result.status });
			onResult?.(undefined, undefined, result.status);
			return;
		}
		if (result.refreshing) return;
		const { forum, cached, cachePath } = result;
		const summary = summarizeForum(forum);
		if (libraryPaper && !result.refreshError)
			publishPaperReviews(vaultPath, meta, { summary, persisted: !!cachePath });
		onResult?.(summary, { forum, cached, cachePath: cachePath ?? null });
	});
	const reportFailure = useEffectEvent((state: ReviewState | null) => {
		if (state?.status === "failed") notifyError(t("failed"));
		if (state?.status === "ready" && state.refreshError) {
			notifyError(
				t(state.refreshError === "failed" ? "refreshFailed" : "rateLimited"),
			);
		}
	});
	useEffect(() => {
		reportFailure(current);
		indexResult(current);
	}, [current]);

	// Fetch only on a user action. Ignore a late result after a switch, close
	// or reopen, even if the user has already returned to the same paper.
	async function load(action: OpenReviewAction = "open") {
		if (!url || current?.status === "loading") return;
		const last = current?.status === "ready" ? current : null;
		if (last?.refreshing) return;
		const pending: ReviewState = last
			? { ...last, refreshing: true, refreshError: undefined }
			: { url, paperKey, status: "loading" };
		setState(pending);
		let result: ReviewState;
		try {
			const snapshot = await callCommand(() =>
				commands.paperOpenreviewReviews(
					url,
					action,
					vaultPath && meta?.path && !isRemoteVaultHandle(vaultPath)
						? { vaultPath, path: meta.path }
						: null,
				),
			);
			result = {
				url,
				paperKey,
				status: "ready",
				revision: (last?.revision ?? 0) + 1,
				...snapshot,
			};
		} catch (error) {
			const status = reviewFailure(error);
			// Keep the expanded discussion after network errors, but never
			// keep using a snapshot after the server denies access.
			result =
				last && (status === "failed" || status === "rateLimited")
					? { ...last, refreshError: status }
					: { url, paperKey, status, verificationAtStart: verification };
		}
		setState((previous) => (previous === pending ? result : previous));
	}

	return { current, load, close: () => setState(null) };
}

function NoteText({
	note,
	url,
	translations,
}: {
	note: OpenReviewNote;
	url: string;
	translations?: ReadonlyMap<string, string>;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const render = (value: string) => translations?.get(value) ?? value;
	return (
		<div className="flex select-text flex-col gap-2 text-xs leading-relaxed [overflow-wrap:anywhere]">
			{REVIEW_FIELDS.map((key) =>
				note[key] ? (
					<div key={key}>
						<div className="font-medium text-muted-foreground">{t(key)}</div>
						<p className="whitespace-pre-wrap">
							{key === "rating" || key === "confidence" || key === "decision"
								? note[key]
								: render(note[key])}
						</p>
					</div>
				) : null,
			)}
			{note.text && <p className="whitespace-pre-wrap">{render(note.text)}</p>}
			<a
				className="inline-flex w-fit items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
				href={openReviewPostHref(url, note.id)}
				onClick={openReviewInSidebar}
				target="_blank"
				rel="noreferrer"
			>
				{t("source")}
				<ExternalLink className="size-3" aria-hidden />
			</a>
		</div>
	);
}

function ThreadContent({
	note,
	replies,
	forum,
}: {
	note: OpenReviewNote;
	replies: OpenReviewNote[];
	forum: OpenReviewForum;
}) {
	const { url } = forum;
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const { task, run, stop } =
		useOpenReviewTask<Map<string, string>>("translate");
	const [original, setOriginal] = useState(false);
	const [done, setDone] = useState(0);
	const passages = reviewPassages([note, ...replies]);
	const translations =
		task.status === "ready" && !original ? task.result : undefined;
	const label =
		task.status === "running"
			? t("stop")
			: task.status === "failed"
				? t("retry")
				: task.status === "ready"
					? t(original ? "showTranslation" : "showOriginal")
					: t(replies.length ? "translateThread" : "translate");
	return (
		<div className="flex flex-col gap-3 pb-3">
			<div className="flex flex-wrap items-center gap-1 text-caption text-muted-foreground">
				{passages.length > 0 && (
					<Button
						type="button"
						variant="outline"
						size="xs"
						title={task.status === "idle" ? t("translateHint") : label}
						onClick={() => {
							if (task.status === "running") return stop();
							if (task.status === "ready") return setOriginal(!original);
							setDone(0);
							void run((signal) =>
								translateReviewPassages(passages, signal, setDone),
							);
						}}
					>
						{task.status === "running" ? (
							<Square aria-hidden />
						) : (
							<Languages
								className="hidden @[13rem]/reviews:block"
								aria-hidden
							/>
						)}
						{label}
					</Button>
				)}
				<OpenReviewChatButton forum={forum} thread={[note, ...replies]} />
				{task.status === "running" && (
					<span role="status">
						{done}/{passages.length}
					</span>
				)}
				{task.status === "failed" && (
					<span role="alert" className="[overflow-wrap:anywhere]">
						{task.message}
					</span>
				)}
			</div>
			<NoteText note={note} url={url} translations={translations} />
			{replies.map((reply) => (
				<div key={reply.id} className="border-l-2 pl-2">
					<p className="mb-1 text-xs font-medium">{t(reply.kind)}</p>
					<NoteText note={reply} url={url} translations={translations} />
				</div>
			))}
		</div>
	);
}

function ReviewList({ forum }: { forum: OpenReviewForum }) {
	const { t, i18n } = useTranslation("sidebar", {
		keyPrefix: "paperInfo.reviews",
	});
	const translate = useSettings((s) => s.translate);
	const languageKey = [
		translate.provider,
		translate.provider === "agent" && translate.agentId,
		translate.provider === "agent" && translate.modelId,
		translate.sourceLang,
		translate.targetLang,
		i18n.language,
	].join(":");
	const threads = openReviewThreads(forum.notes);
	let number = 0;
	return (
		<div className="@container/reviews divide-y">
			{!threads.some(({ note }) => note.kind === "review") && (
				<p className="py-2 text-xs text-muted-foreground">{t("empty")}</p>
			)}
			{threads.map(({ note, replies }) => (
				<details key={note.id} className="group/review">
					<summary className="sticky top-0 z-10 flex cursor-pointer list-none flex-wrap items-center gap-1 rounded-sm bg-sidebar py-2 text-xs hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring @[13rem]/reviews:gap-x-2 [&::-webkit-details-marker]:hidden">
						<span className="inline-flex items-center gap-1 font-medium">
							<ChevronRight
								className="size-3.5 text-muted-foreground group-open/review:rotate-90"
								aria-hidden
							/>
							{note.kind === "review"
								? t("review", { number: ++number })
								: t(note.kind)}
						</span>
						{note.decision && (
							<span className="font-medium [overflow-wrap:anywhere]">
								{note.decision}
							</span>
						)}
						{(["rating", "confidence"] as const).map((key) => {
							const value = note[key];
							return value ? (
								<span
									key={key}
									className="min-w-0 truncate text-caption text-muted-foreground"
									title={value}
								>
									{t(key)}{" "}
									<strong className="text-foreground tabular-nums">
										{shortOpenReviewScore(value)}
									</strong>
								</span>
							) : null;
						})}
						{replies.length > 0 && (
							<span
								className="ml-auto inline-flex items-center gap-1 text-caption text-muted-foreground"
								title={t("replies", { count: replies.length })}
							>
								<MessageSquare className="size-3" aria-hidden />
								<span aria-hidden>{replies.length}</span>
								<span className="sr-only">
									{t("replies", { count: replies.length })}
								</span>
							</span>
						)}
					</summary>
					<ThreadContent
						key={languageKey}
						note={note}
						replies={replies}
						forum={forum}
					/>
				</details>
			))}
		</div>
	);
}

function ReviewTimestamp({ forum, cached, cachePath }: OpenReviewResult) {
	const { t, i18n } = useTranslation("sidebar", {
		keyPrefix: "paperInfo.reviews",
	});
	const time = new Date(forum.fetchedAt).toLocaleString(i18n.language, {
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});
	const label = (
		<time dateTime={forum.fetchedAt}>
			{t(cached ? "cached" : "updated", { time })}
		</time>
	);
	return (
		<div className="pt-1 text-caption text-muted-foreground">
			{cachePath ? (
				<button
					type="button"
					className="inline-flex items-center gap-1 hover:text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
					title={t("showCache")}
					aria-label={t("showCache")}
					onClick={() =>
						void revealFilePath(cachePath).catch(() =>
							notifyError(i18n.t("sidebar:fileTree.revealFailed")),
						)
					}
				>
					<FolderOpen className="size-3" aria-hidden />
					{label}
				</button>
			) : (
				label
			)}
		</div>
	);
}

export function OpenReviewPanel({
	state,
	load,
}: {
	state: ReviewState;
	load: (action: OpenReviewAction) => Promise<void>;
}) {
	const { t } = useTranslation("sidebar", { keyPrefix: "paperInfo.reviews" });
	const { status, url } = state;
	return (
		<div className="flex min-h-0 flex-1 flex-col px-3 pb-2">
			<div className="flex shrink-0 items-center gap-2 border-b pb-1 text-xs text-muted-foreground">
				<a
					href={url}
					onClick={openReviewInSidebar}
					target="_blank"
					rel="noreferrer"
					title={t("forum")}
					className="inline-flex min-w-0 flex-1 items-center gap-1 hover:text-foreground hover:underline"
				>
					<span className="truncate">
						{(status === "ready" && state.forum.venue) || "OpenReview"}
					</span>
					<ExternalLink className="size-3 shrink-0" aria-hidden />
				</a>
				{status === "ready" && (
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						title={t("refresh")}
						aria-label={t("refresh")}
						disabled={state.refreshing}
						aria-busy={state.refreshing}
						onClick={() => void load("refresh")}
					>
						<RefreshCw
							className={state.refreshing ? "animate-spin" : undefined}
							aria-hidden
						/>
					</Button>
				)}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
				{status === "ready" ? (
					<div key={state.revision}>
						<ReviewTimestamp {...state} />
						{state.refreshError && (
							<p className="text-xs text-muted-foreground" role="status">
								{t(
									state.refreshError === "failed"
										? "refreshFailed"
										: "rateLimited",
								)}
							</p>
						)}
						<OpenReviewGuide forum={state.forum} />
						<ReviewList forum={state.forum} />
					</div>
				) : (
					<div className="flex flex-col items-start gap-2 py-2 text-xs text-muted-foreground">
						<p role="status">
							{status === "verification" && supportsSidebarBrowser()
								? t("verificationInSidebar")
								: t(status)}
						</p>
						{status !== "loading" && (
							<Button
								type="button"
								variant="outline"
								size="xs"
								onClick={() =>
									void load(status === "verification" ? "verify" : "refresh")
								}
							>
								{status === "verification" ? t("verify") : t("retry")}
							</Button>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
