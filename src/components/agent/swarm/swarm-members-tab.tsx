import { CircleAlert, Eye, Pencil, Search, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageResponse } from "@/components/agent/message";
import {
	getMemberLastPostId,
	getMemberLatestSnippet,
	SWARM_MARKDOWN_SAFE_CLASS,
	SwarmMemberStatusDot,
	ToolStatusGlyph,
} from "@/components/agent/swarm/swarm-primitives";
import { Badge } from "@/components/ui/badge";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import {
	InputGroup,
	InputGroupAddon,
	InputGroupButton,
	InputGroupInput,
} from "@/components/ui/input-group";
import { Marker, MarkerContent } from "@/components/ui/marker";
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
import {
	isTerminalSwarmStatus,
	type SwarmMemberSnapshot,
	type SwarmMemberStreamState,
	type SwarmSnapshot,
	swarmMemberStreamKey,
} from "@/lib/agent/swarm-types";
import { cn } from "@/lib/core/utils";
import { scrollBehavior } from "@/lib/platform/motion";

export type SwarmMembersTabProps = {
	swarm: SwarmSnapshot;
	streams: Record<string, SwarmMemberStreamState>;
	selectedMemberName: string | null;
	mutating?: boolean;
	onSelectMember: (memberName: string | null) => void;
	onKillMember?: (memberName: string) => Promise<void> | void;
	onOpenSource?: (ref: string) => void;
	className?: string;
};

const MemberRow = memo(function MemberRow({
	member,
	lastPostId,
	snippet,
	stream,
	expanded,
	canKill,
	mutating,
	onToggle,
	onKill,
	onOpenSource,
}: {
	member: SwarmMemberSnapshot;
	lastPostId: number | null;
	snippet: string;
	stream?: SwarmMemberStreamState;
	expanded: boolean;
	canKill: boolean;
	mutating: boolean;
	onToggle: () => void;
	onKill?: () => void;
	onOpenSource?: (ref: string) => void;
}) {
	const { t } = useTranslation("agent");
	const rowRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!expanded) return;
		const el = rowRef.current;
		if (!el || typeof el.scrollIntoView !== "function") return;
		el.scrollIntoView({ block: "nearest", behavior: scrollBehavior() });
	}, [expanded]);

	const roleLabel = member.isCoordinator
		? t("swarm.members.coordinator")
		: member.roleName?.trim() || t("swarm.members.worker");
	const modelLabel = member.modelId?.trim() || member.agentName;
	return (
		<div
			ref={rowRef}
			data-swarm-member-row={member.name}
			className="min-w-0 p-2"
		>
			<TraceCollapsible open={expanded} onOpenChange={onToggle}>
				<TraceCollapsibleTrigger className="w-full items-start p-1">
					<Trace className="gap-1">
						<TraceLine
							className="w-full text-xs"
							status={member.lastError ? "error" : undefined}
						>
							<TraceIcon>
								<SwarmMemberStatusDot status={member.status} />
							</TraceIcon>
							<TraceTitle className="font-medium text-foreground">
								@{member.name}
							</TraceTitle>
							<TraceDescription className="ml-auto max-w-[45%] truncate">
								{roleLabel} {lastPostId !== null && ` · #${lastPostId}`}
							</TraceDescription>
						</TraceLine>
						{snippet && (
							<span className="line-clamp-2 pl-6 text-xs whitespace-normal [overflow-wrap:anywhere]">
								{snippet}
							</span>
						)}
					</Trace>
				</TraceCollapsibleTrigger>
				<TraceCollapsibleContent className="flex flex-col gap-2 py-2 text-xs">
					<div className="flex flex-wrap items-center gap-1.5">
						<Badge variant="secondary">
							{t(`swarm.memberStatus.${member.status}`)}
						</Badge>
						<Badge variant="outline">
							{member.accessMode === "read-only" ? <Eye /> : <Pencil />}
							{t(
								member.accessMode === "read-only"
									? "swarm.members.readOnly"
									: "swarm.members.readWrite",
							)}
						</Badge>
						<span className="min-w-0 truncate text-muted-foreground">
							{modelLabel}
						</span>
						{canKill && onKill && (
							<Button
								variant="ghost"
								size="xs"
								className="text-destructive"
								disabled={mutating}
								onClick={onKill}
							>
								{t("swarm.members.kill")}
							</Button>
						)}
					</div>
					{member.lastError && (
						<TraceLine status="error" className="items-start text-xs">
							<TraceIcon>
								<CircleAlert />
							</TraceIcon>
							{member.lastError}
						</TraceLine>
					)}
					{member.brief.trim() && (
						<>
							<Marker variant="border" className="text-xs">
								<MarkerContent>{t("swarm.members.brief")}</MarkerContent>
							</Marker>
							<Bubble variant="muted" className="max-w-full">
								<BubbleContent className="select-text text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
									{member.brief}
								</BubbleContent>
							</Bubble>
						</>
					)}
					{stream && (stream.tools.length > 0 || stream.text.trim()) && (
						<>
							<Marker className="text-xs">
								<MarkerContent>{t("swarm.members.liveOutput")}</MarkerContent>
							</Marker>
							<Trace>
								{stream.tools.slice(-6).map((tool) => (
									<TraceLine key={tool.id} className="text-xs">
										<TraceIcon>
											<ToolStatusGlyph status={tool.status} />
										</TraceIcon>
										<TraceTitle>{tool.title}</TraceTitle>
									</TraceLine>
								))}
							</Trace>
							{stream.text.trim() && (
								<MessageResponse
									className={SWARM_MARKDOWN_SAFE_CLASS}
									onOpenSource={onOpenSource}
								>
									{stream.text}
								</MessageResponse>
							)}
						</>
					)}
				</TraceCollapsibleContent>
			</TraceCollapsible>
		</div>
	);
});

export const SwarmMembersTab = memo(function SwarmMembersTab({
	swarm,
	streams,
	selectedMemberName,
	mutating = false,
	onSelectMember,
	onKillMember,
	onOpenSource,
	className,
}: SwarmMembersTabProps) {
	const { t } = useTranslation("agent");
	const [query, setQuery] = useState("");
	const [retiredOpen, setRetiredOpen] = useState(false);

	const terminal = isTerminalSwarmStatus(swarm.status);

	// Reset local search when switching swarms.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset per swarm id
	useEffect(() => {
		setQuery("");
	}, [swarm.swarmId]);

	const { activeMembers, retiredMembers } = useMemo(() => {
		const q = query.trim().toLowerCase();
		const active: SwarmMemberSnapshot[] = [];
		const retired: SwarmMemberSnapshot[] = [];

		for (const member of swarm.members) {
			if (q) {
				const haystack = [
					member.name,
					member.roleName ?? "",
					member.agentName,
					member.modelId ?? "",
					member.brief,
				]
					.join(" ")
					.toLowerCase();
				if (!haystack.includes(q)) continue;
			}
			if (!member.isCoordinator && member.status === "stopped") {
				retired.push(member);
			} else {
				active.push(member);
			}
		}

		active.sort((a, b) => {
			if (a.isCoordinator && !b.isCoordinator) return -1;
			if (!a.isCoordinator && b.isCoordinator) return 1;
			return a.name.localeCompare(b.name);
		});

		return { activeMembers: active, retiredMembers: retired };
	}, [query, swarm.members]);

	// Automatically reveal retired section when selecting a retired member from Overview/Graph.
	useEffect(() => {
		if (
			selectedMemberName &&
			retiredMembers.some((m) => m.name === selectedMemberName)
		) {
			setRetiredOpen(true);
		}
	}, [retiredMembers, selectedMemberName]);

	const effectiveRetiredOpen = retiredOpen || query.trim().length > 0;
	const hasAnyVisible = activeMembers.length > 0 || retiredMembers.length > 0;

	return (
		<div
			className={cn(
				"flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
				className,
			)}
		>
			<div className="shrink-0 border-b p-2">
				<InputGroup className="h-8">
					<InputGroupInput
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("swarm.members.searchPlaceholder")}
						aria-label={t("swarm.members.searchPlaceholder")}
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
			</div>
			{/* Active + Collapsible Retired List */}
			<div className="agentero-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain">
				{!hasAnyVisible ? (
					<div className="flex items-center justify-center px-6 py-12 text-center text-xs text-muted-foreground">
						{t("swarm.members.empty")}
					</div>
				) : (
					<div className="min-w-0 pb-3">
						{activeMembers.length > 0 ? (
							<div className="divide-y divide-foreground/[0.07]">
								{activeMembers.map((member) => {
									const stream =
										streams[swarmMemberStreamKey(swarm.swarmId, member.name)];
									const expanded = selectedMemberName === member.name;
									return (
										<MemberRow
											key={member.name}
											member={member}
											lastPostId={getMemberLastPostId(member.name, swarm.posts)}
											snippet={getMemberLatestSnippet(
												member,
												swarm.posts,
												stream,
											)}
											stream={stream}
											expanded={expanded}
											canKill={!terminal && !member.isCoordinator}
											mutating={mutating}
											onToggle={() =>
												onSelectMember(expanded ? null : member.name)
											}
											onKill={
												onKillMember
													? () => void onKillMember(member.name)
													: undefined
											}
											onOpenSource={onOpenSource}
										/>
									);
								})}
							</div>
						) : null}

						{/* Collapsible RETIRED N Section */}
						{retiredMembers.length > 0 ? (
							<TraceCollapsible
								open={effectiveRetiredOpen}
								onOpenChange={setRetiredOpen}
							>
								<TraceCollapsibleTrigger className="m-3">
									<TraceLine className="text-xs">
										<TraceTitle>{t("swarm.members.retired")}</TraceTitle>
										<TraceDescription>{retiredMembers.length}</TraceDescription>
									</TraceLine>
								</TraceCollapsibleTrigger>
								<TraceCollapsibleContent>
									{retiredMembers.map((member) => {
										const stream =
											streams[swarmMemberStreamKey(swarm.swarmId, member.name)];
										const expanded = selectedMemberName === member.name;
										return (
											<MemberRow
												key={member.name}
												member={member}
												lastPostId={getMemberLastPostId(
													member.name,
													swarm.posts,
												)}
												snippet={getMemberLatestSnippet(
													member,
													swarm.posts,
													stream,
												)}
												stream={stream}
												expanded={expanded}
												canKill={false}
												mutating={mutating}
												onToggle={() =>
													onSelectMember(expanded ? null : member.name)
												}
												onOpenSource={onOpenSource}
											/>
										);
									})}
								</TraceCollapsibleContent>
							</TraceCollapsible>
						) : null}
					</div>
				)}
			</div>
		</div>
	);
});
