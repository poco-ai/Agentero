import { ChevronRight, Copy, Loader2, Sparkles } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { OpenReviewChatButton } from "@/components/sidebar/openreview-chat";
import { openReviewInSidebar } from "@/components/sidebar/openreview-link";
import { useOpenReviewTask } from "@/components/sidebar/use-openreview-task";
import { Button } from "@/components/ui/button";
import type { OpenReviewForum } from "@/generated/bindings";
import { openReviewPostHref } from "@/lib/paper/external-links";
import { prepareOpenReviewAgent } from "@/lib/paper/openreview-agent";
import { openReviewAnalysis } from "@/lib/paper/openreview-analysis";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { loadSettings } from "@/lib/settings";

type Guide = { text: string; sources: string[]; clipped: boolean };

// Only a valid numeric citation gets a link. Never render model HTML or
// navigate to model-supplied URLs. Keep references in the clipboard version.
function cite(guide: Guide, url: string, label: string) {
	const content: ReactNode[] = [];
	const references = new Set<string>();
	let cursor = 0;
	for (const match of guide.text.matchAll(/\[([1-9]\d?)\]/g)) {
		const id = guide.sources[Number(match[1]) - 1];
		if (!id) continue;
		const href = openReviewPostHref(url, id);
		content.push(
			guide.text.slice(cursor, match.index),
			<a
				key={match.index}
				href={href}
				onClick={openReviewInSidebar}
				title={label}
				target="_blank"
				rel="noreferrer"
				className="text-primary underline underline-offset-2"
			>
				{match[0]}
			</a>,
		);
		references.add(`${match[0]} ${href}`);
		cursor = match.index + match[0].length;
	}
	content.push(guide.text.slice(cursor));
	return {
		content,
		cited: references.size > 0,
		copy: [guide.text, "", ...(references.size ? references : [url])]
			.join("\n")
			.trim(),
	};
}

export function OpenReviewGuide({ forum }: { forum: OpenReviewForum }) {
	const { t, i18n } = useTranslation("sidebar", { keyPrefix: "paperInfo" });
	const { task, run, stop } = useOpenReviewTask<Guide>("guide");
	const [collapsed, setCollapsed] = useState(false);
	if (!forum.notes.length) return null;
	const canAnalyze = forum.notes.some((note) => note.kind !== "decision");
	const ready = task.status === "ready";
	const running = task.status === "running";
	const guide =
		ready && !collapsed
			? cite(task.result, forum.url, t("reviews.source"))
			: null;

	function analyze() {
		if (ready) return setCollapsed(!collapsed);
		void run(async (signal) => {
			const language = loadSettings().aiResponseLanguage;
			const { prompt, sources, clipped } = openReviewAnalysis(
				forum,
				forum.title ?? undefined,
				language === "auto" ? i18n.language : language,
			);
			const ask = await prepareOpenReviewAgent("qa", signal);
			const text = await ask(prompt);
			return { text, sources, clipped };
		});
	}
	return (
		<div className="@container/reviews border-b py-1 text-xs">
			<div className="flex flex-wrap items-center justify-between gap-1">
				{canAnalyze && (
					<Button
						type="button"
						size="xs"
						variant="ghost"
						className="-ml-1.5"
						disabled={running}
						aria-expanded={ready ? !collapsed : undefined}
						title={ready ? t("reviews.guide") : t("reviews.analyzeHint")}
						onClick={analyze}
					>
						{running ? (
							<Loader2 className="animate-spin" aria-hidden />
						) : (
							<Sparkles className="hidden @[13rem]/reviews:block" aria-hidden />
						)}
						{t(
							ready
								? "reviews.guide"
								: task.status === "failed"
									? "reviews.retry"
									: "reviews.analyze",
						)}
						{ready && (
							<ChevronRight
								className={collapsed ? "" : "rotate-90"}
								aria-hidden
							/>
						)}
					</Button>
				)}
				<OpenReviewChatButton forum={forum} />
				{running && (
					<Button type="button" size="xs" variant="ghost" onClick={stop}>
						{t("reviews.stop")}
					</Button>
				)}
				{guide && (
					<Button
						type="button"
						size="icon-xs"
						variant="ghost"
						aria-label={t("reviews.copyGuide")}
						title={t("reviews.copyGuide")}
						onClick={() =>
							void copyTextToClipboard(guide.copy, {
								successMessage: t("copied", { label: t("reviews.guide") }),
								errorMessage: t("copyFailed"),
							})
						}
					>
						<Copy aria-hidden />
					</Button>
				)}
			</div>
			{task.status === "failed" && (
				<p
					role="alert"
					className="pb-1 text-muted-foreground [overflow-wrap:anywhere]"
				>
					{task.message}
				</p>
			)}
			{guide && ready && (
				<div className="select-text pb-2 leading-relaxed [overflow-wrap:anywhere]">
					<p className="pb-1 text-caption text-muted-foreground">
						{task.result.clipped
							? t("reviews.clipped")
							: guide.cited
								? t("reviews.guideHint")
								: t("reviews.noCitations")}
						{!guide.cited && (
							<a
								href={forum.url}
								onClick={openReviewInSidebar}
								className="ml-1 underline underline-offset-2"
								target="_blank"
								rel="noreferrer"
							>
								{t("reviews.forum")}
							</a>
						)}
					</p>
					<p className="whitespace-pre-wrap">{guide.content}</p>
				</div>
			)}
		</div>
	);
}
