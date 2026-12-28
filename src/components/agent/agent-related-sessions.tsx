import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentLogo } from "@/components/agent/agent-logo";
import {
	useAgentSessionScope,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import { useSessionMetaStore } from "@/hooks/use-app-stores";
import { formatLocaleTimestamp } from "@/i18n";
import type { AgentTemplate } from "@/lib/agent";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import type {
	AgentOption,
	ChatSessionHistoryItem,
} from "@/lib/agent/chat-state";
import {
	getCachedHistoryTitle,
	getOverriddenHistoryTitle,
} from "@/lib/agent/history-title-cache";
import { cachedHarnessHistory } from "@/lib/agent/session-history-cache";
import {
	hasPendingCompletion,
	parseSessionMetaKey,
	sessionMetaKeysForPaper,
	sessionPaperRef,
} from "@/lib/agent/session-meta-store";
import { cn } from "@/lib/core/utils";
import { notifyError } from "@/lib/platform/notify";

export type AgentRelatedSessionsProps = {
	paperId: string | null;
	vaultPath: string | null;
	/** The area belongs to the empty draft; an open conversation hides it. */
	activeTabId: string;
	selectedAgentId: string | null;
	options: AgentOption[];
	submitting: boolean;
	switching: boolean;
	/** The agent's listeners are up, so a row can actually be opened. */
	agentReady: boolean;
	onSelectAgent: (option: AgentOption) => Promise<void>;
	onOpenSession: (
		item: ChatSessionHistoryItem,
		onLoadFailed: (item: ChatSessionHistoryItem) => void,
	) => boolean;
};

type RelatedSessionRow = {
	key: string;
	item: ChatSessionHistoryItem;
	pending: boolean;
	sortTime: number;
	agentTemplate: AgentTemplate | undefined;
	/** The conversation already open in this panel, when there is one. */
	live: AgentSessionRecord | undefined;
};

/**
 * Conversations this paper was used in, restored with one click. The edge is
 * stored per session, so the paper side is looked up on read.
 */
export const AgentRelatedSessions = memo(function AgentRelatedSessions({
	paperId,
	vaultPath,
	activeTabId,
	selectedAgentId,
	options,
	submitting,
	switching,
	agentReady,
	onSelectAgent,
	onOpenSession,
}: AgentRelatedSessionsProps) {
	const { t, i18n } = useTranslation("agent");
	const { store: sessionStore } = useAgentSessionScope();
	const entries = useSessionMetaStore((state) => state.entries);
	const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [pendingRow, setPendingRow] = useState<RelatedSessionRow | null>(null);
	// Identity of the open conversations only: stream flushes swap `lines` and
	// must not re-render this list.
	const openSessionsKey = useAgentSessionStore((state) =>
		state.sessions
			.map(
				(session) =>
					`${session.agentId}\u0000${session.id}\u0000${session.providerSessionId ?? ""}`,
			)
			.join("\n"),
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: openSessionsKey is the re-read signal; dropping it would freeze the snapshot
	const rows = useMemo<RelatedSessionRow[]>(() => {
		if (activeTabId !== "draft") return [];
		const openSessions = sessionStore.getState().sessions;
		const next: RelatedSessionRow[] = [];
		for (const key of sessionMetaKeysForPaper(entries, paperId, vaultPath)) {
			const entry = entries[key];
			const ref = sessionPaperRef(entry, paperId, vaultPath);
			if (!entry || !ref) continue;
			const { agentId, sessionId } = parseSessionMetaKey(key);
			if (!sessionId) continue;
			const agent = agentId ?? "";
			const listed = agent
				? cachedHarnessHistory(vaultPath, agent)?.sessions.find(
						(session) => session.sessionId === sessionId,
					)
				: undefined;
			const title =
				getOverriddenHistoryTitle(agent, sessionId, sessionId) ??
				getCachedHistoryTitle(agent, sessionId) ??
				listed?.title?.trim() ??
				entry.titleSnapshot ??
				t("relatedSessions.untitled");
			const updatedAt = listed?.updatedAt?.trim() || undefined;
			const parsed = updatedAt ? Date.parse(updatedAt) : Number.NaN;
			const option = options.find((candidate) => candidate.id === agent);
			next.push({
				key,
				pending: hasPendingCompletion(entry),
				sortTime: Number.isFinite(parsed) ? parsed : ref.addedAt,
				agentTemplate: option?.template,
				live: openSessions.find(
					(session) =>
						session.agentId === agent &&
						(session.id === sessionId ||
							session.providerSessionId?.trim() === sessionId),
				),
				item: {
					id: sessionId,
					agentId: agent,
					agentName: option?.name ?? agent,
					title,
					source: "external",
					startedAt: updatedAt ?? new Date(ref.addedAt).toISOString(),
					updatedAt,
					lines: [],
					status: "completed",
					providerSessionId: sessionId,
					resumeable: true,
				},
			});
		}
		return next.sort((a, b) => {
			if (a.pending !== b.pending) return a.pending ? -1 : 1;
			return b.sortTime - a.sortTime;
		});
	}, [
		activeTabId,
		entries,
		openSessionsKey,
		options,
		paperId,
		sessionStore,
		t,
		vaultPath,
	]);

	const markUnavailable = useCallback((key: string) => {
		setUnavailable((prev) => new Set(prev).add(key));
	}, []);

	// A row from another agent only loads once the panel has switched, and the
	// loader reads the render-time agent, so the open waits for that render. A
	// switch that never starts leaves `switching` false, which drops the row.
	useEffect(() => {
		if (!pendingRow) return;
		if (pendingRow.item.agentId !== selectedAgentId) {
			if (!switching) {
				setPendingRow(null);
				notifyError(t("relatedSessions.openFailed"));
			}
			return;
		}
		setPendingRow(null);
		const started = onOpenSession(pendingRow.item, () =>
			markUnavailable(pendingRow.key),
		);
		if (!started) notifyError(t("relatedSessions.openFailed"));
	}, [
		markUnavailable,
		onOpenSession,
		pendingRow,
		selectedAgentId,
		switching,
		t,
	]);

	const handleOpen = useCallback(
		(row: RelatedSessionRow) => {
			// The list shows before the agent finishes starting; a click now would
			// only report a missing agent.
			if (!agentReady) return;
			// A conversation already open in this panel must be handed over as the
			// live record: the synthesized row carries no transcript, so opening it
			// would force a host load and fail for a session that is right here.
			if (!row.live && unavailable.has(row.key)) return;
			const target: RelatedSessionRow = row.live
				? { ...row, item: row.live }
				: row;
			if (target.item.agentId !== selectedAgentId) {
				const option = options.find(
					(candidate) => candidate.id === target.item.agentId,
				);
				if (!option) {
					notifyError(t("relatedSessions.agentMissing"));
					return;
				}
				setPendingRow(target);
				void onSelectAgent(option);
				return;
			}
			setPendingRow(target);
		},
		[agentReady, onSelectAgent, options, selectedAgentId, t, unavailable],
	);

	if (activeTabId !== "draft" || rows.length === 0) return null;

	return (
		<div className="flex max-h-48 shrink-0 flex-col gap-1 overflow-y-auto border-t border-border/60 px-3 py-2">
			<span className="text-muted-foreground text-xs">
				{t("relatedSessions.title")}
			</span>
			{rows.map((row) => {
				const isUnavailable = !row.live && unavailable.has(row.key);
				return (
					<button
						key={row.key}
						type="button"
						disabled={!agentReady || isUnavailable || submitting || switching}
						title={row.item.title}
						className={cn(
							"flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring",
							"hover:bg-muted/70 disabled:cursor-not-allowed disabled:opacity-50",
						)}
						onClick={() => void handleOpen(row)}
					>
						<AgentLogo
							template={row.agentTemplate}
							plain
							className="size-4"
							iconClassName="size-3.5"
						/>
						<span className="min-w-0 flex-1 truncate text-sm">
							{row.item.title}
						</span>
						{isUnavailable ? (
							<span className="shrink-0 text-muted-foreground text-xs">
								{t("relatedSessions.unavailable")}
							</span>
						) : null}
						{row.pending ? (
							<span
								role="img"
								aria-label={t("relatedSessions.unread")}
								className="size-1.5 shrink-0 rounded-full bg-primary"
							/>
						) : null}
						<span className="shrink-0 font-mono text-muted-foreground text-xs tabular-nums">
							{formatLocaleTimestamp(
								row.item.updatedAt ?? row.item.startedAt,
								i18n.language,
							)}
						</span>
					</button>
				);
			})}
		</div>
	);
});
