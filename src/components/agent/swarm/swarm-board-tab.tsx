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
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageResponse } from "@/components/agent/message";
import {
	formatRelativePostTime,
	SWARM_MARKDOWN_SAFE_CLASS,
	SwarmMemberStatusDot,
	SwarmSemanticTagBadge,
} from "@/components/agent/swarm/swarm-primitives";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
	InputGroupTextarea,
} from "@/components/ui/input-group";
import { Marker, MarkerContent } from "@/components/ui/marker";
import {
	Message,
	MessageContent,
	MessageFooter,
	MessageHeader,
} from "@/components/ui/message";
import {
	MessageScroller,
	MessageScrollerButton,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerProvider,
	MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { isPaperReview, reviewPostText } from "@/lib/agent/paper-review";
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

	const me = post.from === "user";
	return (
		<MessageScrollerItem
			messageId={String(post.id)}
			data-swarm-board-post={post.id}
		>
			<Message align={me ? "end" : "start"}>
				<MessageContent className="gap-1">
					<MessageHeader className="flex-wrap gap-1 px-0">
						{sender ? (
							<Button
								variant="link"
								size="xs"
								className="h-auto min-w-0 truncate px-0 font-medium text-foreground"
								onClick={() => onSelectMember(sender.name)}
							>
								@{sender.name}
							</Button>
						) : (
							<span>@{post.from}</span>
						)}
						{post.to.length > 0 && <ArrowRight className="size-3" />}
						{post.to.map((recipient) =>
							memberByName.has(recipient) ? (
								<Button
									key={recipient}
									variant="link"
									size="xs"
									className="h-auto min-w-0 truncate px-0 text-muted-foreground"
									onClick={() => onSelectMember(recipient)}
								>
									@{recipient}
								</Button>
							) : (
								<span key={recipient}>@{recipient}</span>
							),
						)}
						{parsed.tag && <SwarmSemanticTagBadge tag={parsed.tag} />}
						<span className="ml-auto text-[11px] tabular-nums">
							#{post.id}
							{relTime && ` · ${relTime}`}
						</span>
					</MessageHeader>
					<Bubble variant={me ? "user" : "ghost"} className="max-w-full">
						<BubbleContent
							className={cn(
								"min-w-0 select-text",
								collapsed && "max-h-36 overflow-hidden",
							)}
						>
							<MessageResponse
								className={SWARM_MARKDOWN_SAFE_CLASS}
								onOpenSource={onOpenSource}
							>
								{displayBody}
							</MessageResponse>
						</BubbleContent>
					</Bubble>
					{isLong && (
						<MessageFooter>
							<Button
								type="button"
								size="xs"
								variant="ghost"
								aria-expanded={expanded}
								onClick={() => onToggleExpand(post.id)}
							>
								{expanded
									? t("swarm.board.showLess")
									: t("swarm.board.showMore")}
							</Button>
						</MessageFooter>
					)}
				</MessageContent>
			</Message>
		</MessageScrollerItem>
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
	const [query, setQuery] = useState("");
	const [memberFilter, setMemberFilter] = useState<string>("all");
	const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});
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
		const activeWorkers = isPaperReview(swarm)
			? []
			: swarm.members.filter((m) => !m.isCoordinator && m.status !== "stopped");
		return coordinator ? [coordinator, ...activeWorkers] : activeWorkers;
	}, [swarm]);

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
		const review = isPaperReview(swarm);
		const q = query.trim().toLowerCase();
		return swarm.posts
			.map((post) =>
				review ? { ...post, content: reviewPostText(post) } : post,
			)
			.filter((post) => {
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
	}, [memberFilter, query, swarm]);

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
			<div className="flex min-w-0 shrink-0 items-center gap-1 border-b p-2">
				<InputGroup className="h-8">
					<InputGroupInput
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("swarm.board.searchPlaceholder")}
						aria-label={t("swarm.board.searchPlaceholder")}
						className="text-xs"
					/>
					<InputGroupAddon>
						<Search />
					</InputGroupAddon>
					{query && (
						<InputGroupAddon align="inline-end">
							<InputGroupButton
								size="icon-xs"
								aria-label={t("swarm.close")}
								onClick={() => setQuery("")}
							>
								<X />
							</InputGroupButton>
						</InputGroupAddon>
					)}
				</InputGroup>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant={memberFilter !== "all" ? "secondary" : "ghost"}
							size="icon-sm"
							aria-label={t("swarm.board.filterAll")}
						>
							<ListFilter />
						</Button>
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

			<MessageScrollerProvider
				autoScroll={!query.trim()}
				defaultScrollPosition="end"
			>
				<MessageScroller className="min-w-0 flex-1">
					<MessageScrollerViewport className="agentero-scroll overflow-x-hidden">
						<MessageScrollerContent className="gap-4 p-3">
							{!filteredPosts.length && (
								<Marker className="justify-center py-8 text-xs">
									<MarkerContent>{t("swarm.board.empty")}</MarkerContent>
								</Marker>
							)}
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
						</MessageScrollerContent>
					</MessageScrollerViewport>
					<MessageScrollerButton className="absolute right-3 bottom-3" />
				</MessageScroller>
			</MessageScrollerProvider>
			{!terminal && onSend ? (
				<div className="shrink-0 p-2">
					<InputGroup>
						<InputGroupAddon>
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<InputGroupButton className="max-w-24 gap-1">
										<span className="truncate">@{target}</span>
										<ChevronDown />
									</InputGroupButton>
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
						</InputGroupAddon>
						<InputGroupTextarea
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
							className="max-h-24 min-h-8 min-w-0 text-xs"
						/>
						<InputGroupAddon align="inline-end">
							<InputGroupButton
								variant="default"
								size="icon-xs"
								disabled={!canSend}
								aria-label={t("swarm.board.replyPlaceholder", { target })}
								onClick={() => void handleSubmit()}
							>
								{sending ? (
									<LoaderCircle className="size-3 animate-spin" aria-hidden />
								) : (
									<ArrowUp className="size-3.5" aria-hidden />
								)}
							</InputGroupButton>
						</InputGroupAddon>
					</InputGroup>
				</div>
			) : null}
		</div>
	);
});
