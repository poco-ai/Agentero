/**
 * Board tab of the right-side Swarm panel (modeled after Antigravity's
 * Swarm Board):
 * - Top Search input + participant filter icon dropdown
 * - Hairline-separated chronological feed with avatar, `@from → @to`,
 *   `#id · elapsed`, and overflow-safe Markdown body with Show more/less
 * - Compact bottom quick-reply input when the swarm is active
 */

import {
	ArrowRight,
	ArrowUp,
	Check,
	ChevronDown,
	ListFilter,
	LoaderCircle,
	Search,
	X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageResponse } from "@/components/agent/message";
import {
	formatRelativePostTime,
	SWARM_MARKDOWN_SAFE_CLASS,
	SwarmMemberAvatar,
	SwarmMemberStatusDot,
	SwarmSemanticTagBadge,
} from "@/components/agent/swarm/swarm-primitives";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	isTerminalSwarmStatus,
	parsePostSemanticTag,
	type SwarmMemberSnapshot,
	type SwarmPost,
	type SwarmSnapshot,
} from "@/lib/agent/swarm-types";
import { cn } from "@/lib/core/utils";

const LONG_POST_CHAR_THRESHOLD = 360;
const LONG_POST_LINE_THRESHOLD = 7;

export type SwarmBoardTabProps = {
	swarm: SwarmSnapshot;
	sending?: boolean;
	onSelectMember: (memberName: string) => void;
	onSend?: (content: string, target: string) => Promise<void>;
	onOpenSource?: (ref: string) => void;
	className?: string;
};

const BoardPostRow = memo(function BoardPostRow({
	post,
	swarmStartIso,
	memberByName,
	expanded,
	onToggleExpand,
	onSelectMember,
	onOpenSource,
}: {
	post: SwarmPost;
	swarmStartIso: string;
	memberByName: Map<string, SwarmMemberSnapshot>;
	expanded: boolean;
	onToggleExpand: (postId: number) => void;
	onSelectMember: (memberName: string) => void;
	onOpenSource?: (ref: string) => void;
}) {
	const { t } = useTranslation("agent");
	const sender = memberByName.get(post.from);
	const relTime = formatRelativePostTime(post.createdAt, swarmStartIso);

	const parsed = useMemo(
		() => parsePostSemanticTag(post.content),
		[post.content],
	);
	const displayBody = parsed.body || post.content;

	const isLong = useMemo(() => {
		if (displayBody.length > LONG_POST_CHAR_THRESHOLD) return true;
		let lines = 1;
		for (let i = 0; i < displayBody.length; i += 1) {
			if (displayBody.charCodeAt(i) === 10) {
				lines += 1;
				if (lines > LONG_POST_LINE_THRESHOLD) return true;
			}
		}
		return false;
	}, [displayBody]);

	const collapsed = isLong && !expanded;

	return (
		<article
			data-swarm-board-post={post.id}
			className="flex min-w-0 items-start gap-2.5 px-3.5 py-3"
		>
			{sender ? (
				<button
					type="button"
					onClick={() => onSelectMember(sender.name)}
					className="apple-press mt-0.5 shrink-0 rounded-lg outline-none focus-visible:ring-1 focus-visible:ring-ring"
					aria-label={`@${sender.name}`}
				>
					<SwarmMemberAvatar member={sender} size="sm" />
				</button>
			) : (
				<span className="mt-0.5 shrink-0">
					<SwarmMemberAvatar fallbackAuthor={post.from} size="sm" />
				</span>
			)}

			<div className="min-w-0 flex-1">
				{/* Header row: @from → @to   #id · 0:17 */}
				<div className="flex min-w-0 items-baseline justify-between gap-2">
					<div className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs">
						{sender ? (
							<button
								type="button"
								onClick={() => onSelectMember(sender.name)}
								className="min-w-0 truncate font-semibold text-foreground hover:underline outline-none focus-visible:underline"
							>
								@{sender.name}
							</button>
						) : (
							<span className="min-w-0 truncate font-semibold text-foreground">
								@{post.from}
							</span>
						)}

						{post.to.length > 0 ? (
							<span className="inline-flex min-w-0 flex-wrap items-center gap-x-1 text-muted-foreground">
								<ArrowRight
									className="size-2.5 shrink-0 opacity-65"
									aria-hidden
								/>
								{post.to.map((recipient) => {
									const targetMember = memberByName.get(recipient);
									if (targetMember) {
										return (
											<button
												key={recipient}
												type="button"
												onClick={() => onSelectMember(targetMember.name)}
												className="truncate hover:text-foreground outline-none focus-visible:underline"
											>
												@{recipient}
											</button>
										);
									}
									return (
										<span key={recipient} className="truncate">
											@{recipient}
										</span>
									);
								})}
							</span>
						) : null}

						{parsed.tag ? <SwarmSemanticTagBadge tag={parsed.tag} /> : null}
					</div>

					<span className="shrink-0 whitespace-nowrap font-mono text-[11px] tabular-nums text-muted-foreground/70">
						#{post.id}
						{relTime ? ` · ${relTime}` : ""}
					</span>
				</div>

				{/* Markdown body (overflow-safe, collapsible if long) */}
				<div className="relative mt-1 min-w-0">
					<div
						className={cn("min-w-0", collapsed && "max-h-36 overflow-hidden")}
					>
						<MessageResponse
							className={SWARM_MARKDOWN_SAFE_CLASS}
							onOpenSource={onOpenSource}
						>
							{displayBody}
						</MessageResponse>
					</div>
					{collapsed ? (
						<div
							aria-hidden
							className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-sidebar via-sidebar/80 to-transparent"
						/>
					) : null}
				</div>

				{isLong ? (
					<button
						type="button"
						onClick={() => onToggleExpand(post.id)}
						className="mt-1 text-caption font-medium text-muted-foreground hover:text-foreground hover:underline outline-none focus-visible:underline"
					>
						{expanded ? t("swarm.board.showLess") : t("swarm.board.showMore")}
					</button>
				) : null}
			</div>
		</article>
	);
});

export const SwarmBoardTab = memo(function SwarmBoardTab({
	swarm,
	sending = false,
	onSelectMember,
	onSend,
	onOpenSource,
	className,
}: SwarmBoardTabProps) {
	const { t } = useTranslation("agent");
	const scrollerRef = useRef<HTMLDivElement>(null);
	const [query, setQuery] = useState("");
	const [memberFilter, setMemberFilter] = useState<string>("all");
	const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});
	const [pinnedBottom, setPinnedBottom] = useState(true);
	const [draft, setDraft] = useState("");

	const terminal = isTerminalSwarmStatus(swarm.status);

	const memberByName = useMemo(() => {
		const map = new Map<string, SwarmMemberSnapshot>();
		for (const member of swarm.members) {
			map.set(member.name, member);
		}
		return map;
	}, [swarm.members]);

	const participants = useMemo(() => {
		const seen = new Set<string>();
		const ordered: string[] = [];
		for (const member of swarm.members) {
			if (!seen.has(member.name)) {
				seen.add(member.name);
				ordered.push(member.name);
			}
		}
		for (const post of swarm.posts) {
			if (post.from && !seen.has(post.from)) {
				seen.add(post.from);
				ordered.push(post.from);
			}
			for (const recipient of post.to) {
				if (recipient && recipient !== "all" && !seen.has(recipient)) {
					seen.add(recipient);
					ordered.push(recipient);
				}
			}
		}
		return ordered;
	}, [swarm.members, swarm.posts]);

	const selectableTargets = useMemo(() => {
		const coordinator = swarm.members.find((m) => m.isCoordinator);
		const activeWorkers = swarm.members.filter(
			(m) => !m.isCoordinator && m.status !== "stopped",
		);
		return coordinator ? [coordinator, ...activeWorkers] : activeWorkers;
	}, [swarm.members]);

	const defaultTarget =
		selectableTargets[0]?.name ?? swarm.members[0]?.name ?? "coordinator";
	const [target, setTarget] = useState<string>(defaultTarget);

	useEffect(() => {
		if (!selectableTargets.some((m) => m.name === target)) {
			setTarget(defaultTarget);
		}
	}, [defaultTarget, selectableTargets, target]);

	// Reset local view state when switching swarms.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset per swarm id
	useEffect(() => {
		setQuery("");
		setMemberFilter("all");
		setExpandedIds({});
	}, [swarm.swarmId]);

	const filteredPosts = useMemo(() => {
		const q = query.trim().toLowerCase();
		return swarm.posts.filter((post) => {
			if (
				memberFilter !== "all" &&
				post.from !== memberFilter &&
				!post.to.includes(memberFilter)
			) {
				return false;
			}
			if (!q) return true;
			return (
				post.content.toLowerCase().includes(q) ||
				post.from.toLowerCase().includes(q) ||
				post.to.some((recipient) => recipient.toLowerCase().includes(q)) ||
				`#${post.id}`.includes(q)
			);
		});
	}, [memberFilter, query, swarm.posts]);

	const lastFilteredPostId = filteredPosts[filteredPosts.length - 1]?.id ?? 0;

	// Auto-follow newest posts while pinned to bottom and not actively searching.
	useEffect(() => {
		if (!pinnedBottom || query.trim() || lastFilteredPostId === 0) return;
		const el = scrollerRef.current;
		if (!el) return;
		el.scrollTo({ top: el.scrollHeight, behavior: "auto" });
	}, [lastFilteredPostId, pinnedBottom, query]);

	const handleScroll = useCallback(() => {
		const el = scrollerRef.current;
		if (!el) return;
		const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
		setPinnedBottom(distanceFromBottom < 48);
	}, []);

	const handleToggleExpand = useCallback((postId: number) => {
		setExpandedIds((prev) => ({ ...prev, [postId]: !prev[postId] }));
	}, []);

	const canSend =
		Boolean(onSend) && !terminal && !sending && draft.trim().length > 0;

	const handleSubmit = async () => {
		if (!canSend || !onSend) return;
		const text = draft.trim();
		setDraft("");
		try {
			await onSend(text, target);
		} catch {
			setDraft(text);
		}
	};

	const swarmStartIso = swarm.posts[0]?.createdAt || swarm.createdAt;

	return (
		<div
			className={cn(
				"flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
				className,
			)}
		>
			{/* Search + Filter bar */}
			<div className="flex shrink-0 items-center gap-1.5 border-b border-foreground/[0.06] px-3.5 pt-2.5 pb-2 min-w-0">
				<div className="relative flex min-w-0 flex-1 items-center">
					<Search
						className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground/70"
						aria-hidden
					/>
					<input
						type="text"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("swarm.board.searchPlaceholder")}
						className="h-8 w-full min-w-0 rounded-lg border border-foreground/[0.08] bg-background/60 pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground/70 outline-none transition-colors focus:border-foreground/25 focus:bg-background/90 dark:bg-card/55"
					/>
					{query ? (
						<button
							type="button"
							aria-label={t("swarm.close")}
							onClick={() => setQuery("")}
							className="apple-press absolute right-1.5 flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground"
						>
							<X className="size-3" aria-hidden />
						</button>
					) : null}
				</div>

				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							aria-label={t("swarm.board.filterAll")}
							className={cn(
								"apple-press relative flex size-8 shrink-0 items-center justify-center rounded-lg border border-foreground/[0.08] outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
								memberFilter !== "all"
									? "border-foreground/20 bg-foreground/[0.08] text-foreground"
									: "bg-background/50 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground dark:bg-card/45",
							)}
						>
							<ListFilter className="size-3.5" aria-hidden />
							{memberFilter !== "all" ? (
								<span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-foreground" />
							) : null}
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent
						align="end"
						className="apple-glass-popover min-w-44 rounded-xl border-foreground/[0.08] p-1"
					>
						<DropdownMenuItem
							onSelect={() => setMemberFilter("all")}
							className="flex items-center justify-between gap-2 rounded-lg text-xs"
						>
							<span>{t("swarm.board.filterAll")}</span>
							{memberFilter === "all" ? (
								<Check className="size-3 text-foreground" aria-hidden />
							) : null}
						</DropdownMenuItem>
						{participants.length > 0 ? (
							<>
								<DropdownMenuSeparator className="my-1 bg-foreground/[0.08]" />
								{participants.map((name) => (
									<DropdownMenuItem
										key={name}
										onSelect={() => setMemberFilter(name)}
										className="flex items-center justify-between gap-2 rounded-lg text-xs"
									>
										<span className="truncate font-medium">@{name}</span>
										{memberFilter === name ? (
											<Check
												className="size-3 shrink-0 text-foreground"
												aria-hidden
											/>
										) : null}
									</DropdownMenuItem>
								))}
							</>
						) : null}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>

			{/* Chronological Hairline-Separated Feed */}
			<div
				ref={scrollerRef}
				onScroll={handleScroll}
				className="agentero-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
			>
				{filteredPosts.length === 0 ? (
					<div className="flex flex-col items-center justify-center px-6 py-12 text-center text-xs text-muted-foreground">
						<span>{t("swarm.board.empty")}</span>
					</div>
				) : (
					<div className="divide-y divide-foreground/[0.07]">
						{filteredPosts.map((post) => (
							<BoardPostRow
								key={post.id}
								post={post}
								swarmStartIso={swarmStartIso}
								memberByName={memberByName}
								expanded={Boolean(expandedIds[post.id])}
								onToggleExpand={handleToggleExpand}
								onSelectMember={onSelectMember}
								onOpenSource={onOpenSource}
							/>
						))}
					</div>
				)}
			</div>

			{/* Subtle Bottom Quick-Reply Input when Active */}
			{!terminal && onSend ? (
				<div className="apple-glass-footer shrink-0 px-3 py-2 min-w-0">
					<div className="flex min-w-0 items-end gap-1.5 rounded-xl border border-foreground/[0.09] bg-background/85 px-2 py-1.5 transition-colors focus-within:border-foreground/25 dark:bg-card/65">
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<button
									type="button"
									className="apple-press inline-flex h-6 max-w-28 shrink-0 items-center gap-0.5 rounded-md bg-foreground/[0.055] px-1.5 text-[11px] font-medium text-foreground/85 outline-none hover:bg-foreground/[0.09] focus-visible:ring-1 focus-visible:ring-ring"
								>
									<span className="truncate">@{target}</span>
									<ChevronDown
										className="size-2.5 shrink-0 opacity-65"
										aria-hidden
									/>
								</button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="start"
								side="top"
								className="apple-glass-popover min-w-44 rounded-xl border-foreground/[0.08] p-1"
							>
								{selectableTargets.map((member) => (
									<DropdownMenuItem
										key={member.name}
										onSelect={() => setTarget(member.name)}
										className="flex items-center justify-between gap-2 rounded-lg text-xs"
									>
										<span className="flex min-w-0 items-center gap-1.5">
											<SwarmMemberStatusDot status={member.status} />
											<span className="truncate font-medium">
												@{member.name}
											</span>
										</span>
										{member.name === target ? (
											<Check
												className="size-3 shrink-0 text-foreground"
												aria-hidden
											/>
										) : null}
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>

						<textarea
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
							onKeyDown={(e) => {
								if (
									e.key === "Enter" &&
									!e.shiftKey &&
									!e.nativeEvent.isComposing
								) {
									e.preventDefault();
									void handleSubmit();
								}
							}}
							rows={1}
							placeholder={t("swarm.board.replyPlaceholder", { target })}
							className="max-h-24 min-h-6 min-w-0 flex-1 resize-none bg-transparent py-0.5 text-xs leading-snug text-foreground placeholder:text-muted-foreground/70 outline-none"
						/>

						<button
							type="button"
							disabled={!canSend}
							aria-label={t("swarm.board.replyPlaceholder", { target })}
							onClick={() => void handleSubmit()}
							className="apple-press flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground outline-none transition-opacity hover:bg-primary/90 focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-35"
						>
							{sending ? (
								<LoaderCircle className="size-3 animate-spin" aria-hidden />
							) : (
								<ArrowUp className="size-3.5" aria-hidden />
							)}
						</button>
					</div>
				</div>
			) : null}
		</div>
	);
});
