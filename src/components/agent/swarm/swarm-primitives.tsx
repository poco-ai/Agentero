/**
 * Shared visual primitives and pure derived analytics helpers for Agentero's
 * Antigravity-inspired Swarm side panel and inline chat trigger.
 */

import { CheckCircle2, Crown, User, XCircle } from "lucide-react";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import {
	extractPostHeadline,
	isSwarmMemberActive,
	parsePostSemanticTag,
	type SwarmMemberSnapshot,
	type SwarmMemberStatus,
	type SwarmMemberStreamState,
	type SwarmPost,
	type SwarmSemanticTag,
	type SwarmSnapshot,
	type SwarmStatus,
} from "@/lib/agent/swarm-types";
import { cn } from "@/lib/core/utils";

/**
 * Overflow-safe container classes for Markdown rendered inside narrow Swarm
 * panes. Keeps paragraphs, inline code, tables, math, and fenced code blocks
 * strictly within the column so the panel never overflows horizontally.
 */
export const SWARM_MARKDOWN_SAFE_CLASS =
	"min-w-0 max-w-full overflow-hidden select-text text-xs leading-relaxed text-foreground/90 break-words [overflow-wrap:anywhere] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_p]:my-1.5 [&_ul]:my-1.5 [&_ol]:my-1.5 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_img]:max-w-full [&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto";

/** Crisp geometric 3-hex honeycomb mark for Swarm triggers and headers. */
export function SwarmHiveIcon({ className, ...props }: ComponentProps<"svg">) {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.75}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden
			className={cn("size-4 shrink-0", className)}
			{...props}
		>
			<title>Swarm</title>
			<path
				d="M12 2.5L16.2 4.9V9.7L12 12.1L7.8 9.7V4.9L12 2.5Z"
				fill="currentColor"
				fillOpacity={0.14}
			/>
			<path
				d="M7.6 10.6L11.8 13V17.8L7.6 20.2L3.4 17.8V13L7.6 10.6Z"
				fill="currentColor"
				fillOpacity={0.07}
			/>
			<path
				d="M16.4 10.6L20.6 13V17.8L16.4 20.2L12.2 17.8V13L16.4 10.6Z"
				fill="currentColor"
				fillOpacity={0.07}
			/>
		</svg>
	);
}

/** Format post elapsed offset relative to swarm start (`0:00`, `0:17`, `1:04:22`). */
export function formatRelativePostTime(
	postIso: string,
	swarmStartIso: string,
): string {
	const postMs = Date.parse(postIso);
	const startMs = Date.parse(swarmStartIso);
	if (Number.isFinite(postMs) && Number.isFinite(startMs)) {
		const diffSec = Math.max(0, Math.floor((postMs - startMs) / 1000));
		const hours = Math.floor(diffSec / 3600);
		const mins = Math.floor((diffSec % 3600) / 60);
		const secs = diffSec % 60;
		const ss = String(secs).padStart(2, "0");
		if (hours > 0) {
			return `${hours}:${String(mins).padStart(2, "0")}:${ss}`;
		}
		return `${mins}:${ss}`;
	}
	if (!Number.isFinite(postMs)) return "";
	try {
		return new Intl.DateTimeFormat(undefined, {
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
		}).format(new Date(postMs));
	} catch {
		return "";
	}
}

/** Format compact elapsed span for Graph timeline summary (`0s`, `27s`, `44m 25s`, `1h 05m`). */
export function formatElapsedDuration(
	startIso: string,
	endIso: string,
): string {
	const startMs = Date.parse(startIso);
	const endMs = Date.parse(endIso);
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return "0s";
	const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const hours = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	if (hours > 0) {
		return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
	}
	return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** Whether a worker has finished its assigned task in the given post window. */
export function isWorkerTaskDone(
	worker: SwarmMemberSnapshot,
	posts: SwarmPost[],
	swarmStatus?: SwarmStatus,
): boolean {
	if (worker.status === "failing") return false;
	for (let i = posts.length - 1; i >= 0; i -= 1) {
		const post = posts[i];
		if (post.from !== worker.name) continue;
		const { tag } = parsePostSemanticTag(post.content);
		if (tag === "DONE" || tag === "WIN") return true;
		if (tag === "FAIL") return false;
	}
	if (worker.status === "stopped" && !worker.lastError && worker.turns > 0) {
		return true;
	}
	if (swarmStatus === "done" && !worker.lastError) {
		return true;
	}
	return false;
}

export type SwarmThreadState =
	| "done"
	| "working"
	| "waiting"
	| "failing"
	| "stopped";

export type SwarmThreadSummary = {
	memberName: string;
	member: SwarmMemberSnapshot;
	title: string;
	description: string;
	state: SwarmThreadState;
	done: boolean;
};

/** Derive clean Overview work threads from Swarm worker members and posts. */
export function deriveSwarmThreads(swarm: SwarmSnapshot): SwarmThreadSummary[] {
	const workers = swarm.members.filter((m) => !m.isCoordinator);
	return workers.map((worker) => {
		const done = isWorkerTaskDone(worker, swarm.posts, swarm.status);
		const briefHead = extractPostHeadline(worker.brief).headline;
		const title = worker.roleName?.trim() || briefHead || `@${worker.name}`;

		let latestOutgoing: SwarmPost | undefined;
		for (let i = swarm.posts.length - 1; i >= 0; i -= 1) {
			const post = swarm.posts[i];
			if (post.from === worker.name && post.kind !== "system") {
				latestOutgoing = post;
				break;
			}
		}

		const latestBody = latestOutgoing
			? parsePostSemanticTag(latestOutgoing.content).body ||
				latestOutgoing.content
			: "";
		const latestHead = latestBody
			? extractPostHeadline(latestBody).headline
			: "";
		const description =
			latestHead ||
			(worker.roleName?.trim() ? briefHead : "") ||
			worker.lastError ||
			`@${worker.name}`;

		let state: SwarmThreadState;
		if (worker.status === "failing") {
			state = "failing";
		} else if (done) {
			state = "done";
		} else if (isSwarmMemberActive(worker.status)) {
			state = "working";
		} else if (worker.status === "stopped") {
			state = "stopped";
		} else {
			state = "waiting";
		}

		return {
			memberName: worker.name,
			member: worker,
			title,
			description,
			state,
			done,
		};
	});
}

/** Aggregate worker task progress (`done` of `total`). */
export function countSwarmTaskProgress(swarm: SwarmSnapshot): {
	done: number;
	total: number;
} {
	const threads = deriveSwarmThreads(swarm);
	const done = threads.filter((item) => item.done).length;
	return { done, total: threads.length };
}

/** Return the most recent board post ID authored by or targeting a member. */
export function getMemberLastPostId(
	memberName: string,
	posts: SwarmPost[],
): number | null {
	for (let i = posts.length - 1; i >= 0; i -= 1) {
		const post = posts[i];
		if (post.from === memberName || post.to.includes(memberName)) {
			return post.id;
		}
	}
	return null;
}

/** Return a crisp single-preview activity snippet for a member row/card. */
export function getMemberLatestSnippet(
	member: SwarmMemberSnapshot,
	posts: SwarmPost[],
	stream?: SwarmMemberStreamState,
): string {
	if (stream?.activeToolTitle) {
		return stream.activeToolTitle;
	}
	if (stream?.text.trim()) {
		return extractPostHeadline(stream.text).headline;
	}
	for (let i = posts.length - 1; i >= 0; i -= 1) {
		const post = posts[i];
		if (post.from === member.name && post.kind !== "system") {
			const parsed = parsePostSemanticTag(post.content);
			const head = extractPostHeadline(parsed.body || post.content).headline;
			if (head) return head;
		}
	}
	if (member.lastError) return member.lastError;
	return extractPostHeadline(member.brief).headline || member.brief;
}

/** Ambient Swarm status dot (`motion-22`: one indicator carries lifecycle). */
export function SwarmStatusDot({
	status,
	className,
}: {
	status: SwarmStatus;
	className?: string;
}) {
	const color =
		status === "running"
			? "bg-success"
			: status === "waiting"
				? "bg-foreground/65"
				: status === "done"
					? "bg-success"
					: status === "stalled" || status === "budget-exceeded"
						? "bg-warning"
						: status === "failed"
							? "bg-destructive"
							: "bg-muted-foreground/50";
	const pulsing = status === "running";
	return (
		<span
			className={cn(
				"relative inline-flex size-2.5 shrink-0 items-center justify-center",
				className,
			)}
		>
			{pulsing ? (
				<span className="absolute size-2.5 animate-ping rounded-full bg-success/35 motion-reduce:hidden" />
			) : null}
			<span className={cn("relative size-1.5 rounded-full", color)} />
		</span>
	);
}

/** Ambient per-member lifecycle dot. */
export function SwarmMemberStatusDot({
	status,
	className,
}: {
	status: SwarmMemberStatus;
	className?: string;
}) {
	const { t } = useTranslation("agent");
	const label = t(`swarm.memberStatus.${status}`);

	const dotColor =
		status === "running" || status === "starting"
			? "bg-foreground/80"
			: status === "awaiting-permission"
				? "bg-warning"
				: status === "failing"
					? "bg-destructive"
					: status === "idle"
						? "bg-success"
						: "bg-muted-foreground/45";

	const pulsing = status === "running" || status === "starting";

	return (
		<span
			role="img"
			aria-label={label}
			title={label}
			className={cn(
				"relative inline-flex size-2.5 shrink-0 items-center justify-center",
				className,
			)}
		>
			{pulsing ? (
				<span className="absolute size-2.5 animate-ping rounded-full bg-foreground/25 motion-reduce:hidden" />
			) : null}
			<span className={cn("relative size-1.5 rounded-full", dotColor)} />
		</span>
	);
}

/**
 * Rounded-square avatar tile matching Antigravity's calm Swarm cards while
 * using Agentero's AgentLogo marks and inset hairline rings (`design-3`).
 */
export function SwarmMemberAvatar({
	member,
	fallbackAuthor,
	size = "md",
	showStatusDot = false,
	className,
}: {
	member?: SwarmMemberSnapshot | null;
	fallbackAuthor?: string;
	size?: "sm" | "md" | "lg";
	showStatusDot?: boolean;
	className?: string;
}) {
	const sizeClass =
		size === "sm"
			? "size-6 rounded-lg"
			: size === "lg"
				? "size-10 rounded-xl"
				: "size-8 rounded-lg";
	const iconClass =
		size === "sm" ? "size-3.5" : size === "lg" ? "size-5" : "size-4";

	if (!member) {
		const isUser = fallbackAuthor === "user";
		return (
			<span
				aria-hidden
				className={cn(
					"relative inline-flex shrink-0 items-center justify-center bg-foreground/[0.05] text-muted-foreground ring-1 ring-inset ring-foreground/[0.08]",
					sizeClass,
					isUser &&
						"bg-foreground/[0.08] text-foreground/85 ring-foreground/[0.14]",
					className,
				)}
			>
				{isUser ? (
					<User className={iconClass} />
				) : (
					<SwarmHiveIcon className={iconClass} />
				)}
			</span>
		);
	}

	const retired = member.status === "stopped" && !member.isCoordinator;

	return (
		<span
			aria-hidden
			className={cn(
				"relative inline-flex shrink-0 items-center justify-center ring-1 ring-inset",
				sizeClass,
				member.isCoordinator
					? "bg-foreground/[0.06] ring-foreground/[0.16]"
					: "bg-background/80 ring-foreground/[0.09] dark:bg-foreground/[0.05]",
				retired && "opacity-60 grayscale",
				className,
			)}
		>
			<AgentLogo
				template={member.agentTemplate}
				plain
				className="size-full"
				iconClassName={iconClass}
			/>
			{member.isCoordinator && size !== "sm" ? (
				<span className="absolute -top-1 -right-1 flex size-3.5 items-center justify-center rounded-full bg-background text-foreground/80 shadow-xs ring-1 ring-foreground/[0.14]">
					<Crown className="size-2" />
				</span>
			) : null}
			{showStatusDot ? (
				<span className="absolute -right-0.5 -bottom-0.5 flex size-2.5 items-center justify-center rounded-full bg-sidebar ring-1 ring-sidebar">
					<SwarmMemberStatusDot status={member.status} className="size-2" />
				</span>
			) : null}
		</span>
	);
}

/** Compact semantic tag chip (`DONE`, `FAIL`, `ASK`, `FIX`, `INFO`, `WIN`). */
export function SwarmSemanticTagBadge({
	tag,
	className,
}: {
	tag: SwarmSemanticTag;
	className?: string;
}) {
	const tone =
		tag === "DONE" || tag === "WIN"
			? "border-success/35 bg-success/10 text-success"
			: tag === "FAIL"
				? "border-destructive/35 bg-destructive/10 text-destructive"
				: tag === "ASK"
					? "border-foreground/20 bg-foreground/[0.06] text-foreground/85"
					: tag === "FIX"
						? "border-warning/40 bg-warning/10 text-warning"
						: "border-foreground/15 bg-foreground/[0.04] text-muted-foreground";

	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center rounded border px-1 py-0.2 text-[10px] font-semibold tracking-[0.04em] leading-tight uppercase",
				tone,
				className,
			)}
		>
			{tag}
		</span>
	);
}

/** Compact live tool status glyph. */
export function ToolStatusGlyph({ status }: { status: string }) {
	const normalized = status.toLowerCase();
	if (normalized === "completed" || normalized === "done") {
		return (
			<CheckCircle2 className="size-3 shrink-0 text-success" aria-hidden />
		);
	}
	if (normalized === "failed" || normalized === "error") {
		return <XCircle className="size-3 shrink-0 text-destructive" aria-hidden />;
	}
	return (
		<span
			className="relative flex size-3 shrink-0 items-center justify-center"
			aria-hidden
		>
			<span className="absolute size-2.5 animate-ping rounded-full bg-foreground/25 motion-reduce:hidden" />
			<span className="relative size-1.5 rounded-full bg-foreground/75" />
		</span>
	);
}
