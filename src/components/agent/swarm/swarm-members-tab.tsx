/**
 * Members tab of the right-side Swarm panel (modeled after Antigravity's
 * Swarm Members):
 * - Top full-width Search input
 * - Hairline-separated active member rows (`@name`, role, `model · #lastPostId`,
 *   activity snippet) with smooth inline CSS Grid expansion showing status,
 *   access mode, brief, live tools/output, and emergency Kill for active workers
 * - Collapsible `RETIRED N` section at bottom for stopped workers
 */

import { AlertCircle, ChevronDown, Eye, Pencil, Search, X } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageResponse } from "@/components/agent/message";
import {
	getMemberLastPostId,
	getMemberLatestSnippet,
	SWARM_MARKDOWN_SAFE_CLASS,
	SwarmMemberAvatar,
	SwarmMemberStatusDot,
	ToolStatusGlyph,
} from "@/components/agent/swarm/swarm-primitives";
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
	const hasLiveOutput = Boolean(
		stream &&
			(stream.tools.length > 0 ||
				stream.text.trim() ||
				stream.reasoning.trim()),
	);
	const retired = !member.isCoordinator && member.status === "stopped";

	return (
		<div
			ref={rowRef}
			data-swarm-member-row={member.name}
			className={cn(
				"min-w-0 transition-colors",
				expanded && "bg-foreground/[0.025]",
				retired && !expanded && "opacity-80",
			)}
		>
			<button
				type="button"
				aria-expanded={expanded}
				onClick={onToggle}
				className="flex w-full min-w-0 items-start gap-2.5 px-3.5 py-3 text-left transition-colors hover:bg-foreground/[0.03] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
			>
				<SwarmMemberAvatar member={member} size="lg" showStatusDot />

				<div className="min-w-0 flex-1">
					<div className="flex min-w-0 items-baseline justify-between gap-2">
						<div className="flex min-w-0 items-baseline gap-1.5">
							<span className="min-w-0 truncate text-xs font-semibold text-foreground">
								@{member.name}
							</span>
							<span className="max-w-28 shrink-0 truncate text-caption text-muted-foreground">
								{roleLabel}
							</span>
						</div>

						<div className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground/75">
							{modelLabel ? (
								<span className="max-w-28 truncate">{modelLabel}</span>
							) : null}
							{lastPostId !== null ? (
								<span className="shrink-0 whitespace-nowrap">
									{modelLabel ? `· #${lastPostId}` : `#${lastPostId}`}
								</span>
							) : null}
						</div>
					</div>

					{snippet ? (
						<p className="mt-0.5 line-clamp-2 break-words text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
							{snippet}
						</p>
					) : null}
				</div>
			</button>

			{/* Smooth CSS Grid inline detail disclosure */}
			<div
				className={cn(
					"grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
					expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
				)}
			>
				<div className="min-h-0 overflow-hidden">
					<div className="min-w-0 space-y-2.5 border-t border-foreground/[0.06] px-3.5 pt-2.5 pb-3">
						{/* Compact Metadata Row + Kill */}
						<div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
							<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.05] px-2 py-0.5 font-medium text-foreground/85 ring-1 ring-inset ring-foreground/[0.07]">
								<SwarmMemberStatusDot
									status={member.status}
									className="size-2"
								/>
								<span>{t(`swarm.memberStatus.${member.status}`)}</span>
							</span>

							<span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.045] px-2 py-0.5 text-muted-foreground ring-1 ring-inset ring-foreground/[0.07]">
								{member.accessMode === "read-only" ? (
									<Eye className="size-2.5 shrink-0" aria-hidden />
								) : (
									<Pencil className="size-2.5 shrink-0" aria-hidden />
								)}
								<span>
									{member.accessMode === "read-only"
										? t("swarm.members.readOnly")
										: t("swarm.members.readWrite")}
								</span>
							</span>

							<span className="min-w-0 truncate rounded-full bg-foreground/[0.04] px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
								{member.agentName}
								{member.modelId ? ` · ${member.modelId}` : ""}
							</span>

							{canKill && onKill ? (
								<button
									type="button"
									disabled={mutating}
									onClick={onKill}
									className="apple-press ml-auto inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-caption font-medium text-destructive outline-none hover:bg-destructive/12 focus-visible:ring-1 focus-visible:ring-destructive disabled:opacity-40"
								>
									<X className="size-3" aria-hidden />
									<span>{t("swarm.members.kill")}</span>
								</button>
							) : null}
						</div>

						{member.lastError ? (
							<div className="flex min-w-0 items-start gap-2 rounded-lg bg-destructive/10 px-2.5 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20">
								<AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
								<p className="min-w-0 flex-1 break-words leading-relaxed [overflow-wrap:anywhere]">
									{member.lastError}
								</p>
							</div>
						) : null}

						{/* Member Brief */}
						{member.brief.trim() ? (
							<div className="min-w-0 space-y-1">
								<div className="text-[10px] font-semibold tracking-[0.06em] text-muted-foreground/80 uppercase">
									{t("swarm.members.brief")}
								</div>
								<div className="min-w-0 select-text whitespace-pre-wrap break-words rounded-lg bg-background/70 px-2.5 py-2 text-xs leading-relaxed text-foreground/90 ring-1 ring-inset ring-foreground/[0.07] [overflow-wrap:anywhere] dark:bg-card/55">
									{member.brief}
								</div>
							</div>
						) : null}

						{/* Live Output & Active Tools */}
						{hasLiveOutput && stream ? (
							<div className="min-w-0 space-y-1.5">
								<div className="text-[10px] font-semibold tracking-[0.06em] text-muted-foreground/80 uppercase">
									{t("swarm.members.liveOutput")}
								</div>

								{stream.tools.length > 0 ? (
									<div className="min-w-0 space-y-1">
										{stream.tools.slice(-6).map((tool) => (
											<div
												key={tool.id}
												className="flex min-w-0 items-center gap-1.5 rounded-lg bg-background/75 px-2 py-1 text-caption ring-1 ring-inset ring-foreground/[0.06] dark:bg-card/55"
											>
												<ToolStatusGlyph status={tool.status} />
												<span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
													{tool.title}
												</span>
											</div>
										))}
									</div>
								) : null}

								{stream.text.trim() ? (
									<div className="min-w-0 rounded-lg bg-background/75 px-2.5 py-2 ring-1 ring-inset ring-foreground/[0.07] dark:bg-card/55">
										<MessageResponse
											className={SWARM_MARKDOWN_SAFE_CLASS}
											onOpenSource={onOpenSource}
										>
											{stream.text}
										</MessageResponse>
									</div>
								) : null}
							</div>
						) : null}
					</div>
				</div>
			</div>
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
			{/* Search Bar */}
			<div className="shrink-0 border-b border-foreground/[0.06] px-3.5 pt-2.5 pb-2 min-w-0">
				<div className="relative flex min-w-0 items-center">
					<Search
						className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground/70"
						aria-hidden
					/>
					<input
						type="text"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("swarm.members.searchPlaceholder")}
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
							<div className="mt-1 min-w-0 border-t border-foreground/[0.08]">
								<button
									type="button"
									aria-expanded={effectiveRetiredOpen}
									onClick={() => setRetiredOpen((v) => !v)}
									className="flex w-full min-w-0 items-center justify-between gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-foreground/[0.03] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
								>
									<span className="flex items-center gap-2 text-[11px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">
										<span>{t("swarm.members.retired")}</span>
										<span className="tabular-nums text-muted-foreground/75">
											{retiredMembers.length}
										</span>
									</span>
									<ChevronDown
										className={cn(
											"size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
											effectiveRetiredOpen && "rotate-180",
										)}
										aria-hidden
									/>
								</button>

								<div
									className={cn(
										"grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
										effectiveRetiredOpen
											? "grid-rows-[1fr]"
											: "grid-rows-[0fr]",
									)}
								>
									<div className="min-h-0 overflow-hidden">
										<div className="divide-y divide-foreground/[0.07] border-t border-foreground/[0.06]">
											{retiredMembers.map((member) => {
												const stream =
													streams[
														swarmMemberStreamKey(swarm.swarmId, member.name)
													];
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
										</div>
									</div>
								</div>
							</div>
						) : null}
					</div>
				)}
			</div>
		</div>
	);
});
