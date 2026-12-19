/**
 * ACP session history grouped by harness for the Zen sidebar.
 *
 * The Agent panel only lists the selected harness's sessions; Zen aggregates
 * every installed harness so a past conversation can be reopened from the
 * workspace without switching the composer first.
 *
 * Every harness is a separate ACP process, so the list is painted from cached
 * history first and then revalidated harness by harness (bounded concurrency).
 * Waiting for all of them — the old behaviour — left the sidebar empty for as
 * long as the slowest harness needed to start.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
	type AcpSessionInfo,
	type AgentDescriptor,
	listAgents,
	loadSession,
} from "@/lib/agent/api";
import { isBackgroundWorkflowHistoryTitle } from "@/lib/agent/chat-state";
import {
	applyListedHistoryTitles,
	getCachedHistoryTitle,
	getOverriddenHistoryTitle,
	isSessionIdPrefixTitle,
	rememberEmptyAcpSession,
	setCachedHistoryTitle,
	subscribeHistoryEdits,
	titleFromLoadedHistory,
} from "@/lib/agent/history-title-cache";
import {
	cachedHarnessHistory,
	fetchHarnessHistory,
	isHarnessHistoryFresh,
	recentHarnessSessions,
} from "@/lib/agent/session-history-cache";
import { mapLimit } from "@/lib/core/utils";
import { lifecycle } from "@/lib/lifecycle";
import { isTauri } from "@/lib/platform/tauri";

export type ZenHarnessHistory = {
	agent: AgentDescriptor;
	sessions: AcpSessionInfo[];
	/** The harness is known; its history query is still in flight. */
	loading: boolean;
};

export type ZenHarnessHistoryState = {
	sections: ZenHarnessHistory[];
	loading: boolean;
	refresh: () => Promise<void>;
};

/** Cold ACP starts are CPU/IO heavy; keep the fan-out small. */
const LOAD_CONCURRENCY = 3;
const TITLE_CONCURRENCY = 2;

function byDefaultThenName(defaultId: string | null) {
	return (a: AgentDescriptor, b: AgentDescriptor) => {
		if (a.id === defaultId) return -1;
		if (b.id === defaultId) return 1;
		return a.name.localeCompare(b.name);
	};
}

/** Sidebar rows: drop internal workflow runs and sessions the user removed. */
function visibleSessions(
	agentId: string,
	sessions: AcpSessionInfo[],
): AcpSessionInfo[] {
	return applyListedHistoryTitles(
		agentId,
		recentHarnessSessions(sessions).filter(
			(session) => !isBackgroundWorkflowHistoryTitle(session.title ?? ""),
		),
	);
}

type HistorySection<T extends string | null> = ZenHarnessHistory & {
	vaultPath: T;
};
export type VaultHarnessHistory = HistorySection<string>;

export type MultiVaultHistoryState = {
	agents: AgentDescriptor[];
	sections: VaultHarnessHistory[];
	loading: boolean;
	refresh: () => Promise<void>;
};

const MAX_SIDEBAR_VAULTS = 6;

export function useZenHarnessHistory(
	vaultPath: string | null,
	enabled: boolean,
): ZenHarnessHistoryState {
	const vaults = useMemo(() => [vaultPath], [vaultPath]);
	const { sections, loading, refresh } = useHistory(vaults, enabled, "single");
	return { sections, loading, refresh };
}

/**
 * Multi-vault ACP session history aggregator for the Cross-Vault Multi-Project
 * Agent sidebar. Paints cached history per `(vault, agent)` immediately and
 * revalidates stale buckets with bounded concurrency.
 */
export function useZenMultiVaultHistory(
	vaultPaths: string[],
	enabled: boolean,
): MultiVaultHistoryState {
	const vaultsKey = vaultPaths.slice(0, MAX_SIDEBAR_VAULTS).join("\0");
	const vaults = useMemo(
		() => vaultsKey.split("\0").filter(Boolean),
		[vaultsKey],
	);
	return useHistory(vaults, enabled, "multi");
}

/** Only the single-vault sidebar loads untitled sessions in the background. */
function createTitleQueue(
	vaultPath: string | null,
	isCurrent: () => boolean,
	updateRows: (
		agentId: string,
		change: (rows: AcpSessionInfo[]) => AcpSessionInfo[],
	) => void,
) {
	const titleQueue: { agentId: string; sessionId: string }[] = [];
	let titlesLoading = 0;
	const drainTitles = () => {
		while (isCurrent() && titlesLoading < TITLE_CONCURRENCY) {
			const item = titleQueue.shift();
			if (!item) return;
			const { agentId, sessionId } = item;
			titlesLoading += 1;
			void (async () => {
				let title =
					getOverriddenHistoryTitle(agentId, sessionId) ??
					getCachedHistoryTitle(agentId, sessionId);
				if (!title || isSessionIdPrefixTitle(title, sessionId)) {
					const history = await loadSession({
						agentId,
						sessionId,
						vaultPath: vaultPath ?? undefined,
					});
					if (!isCurrent()) return;
					if (!history.lines.length) {
						rememberEmptyAcpSession(agentId, sessionId);
						updateRows(agentId, (rows) =>
							rows.filter((row) => row.sessionId !== sessionId),
						);
						return;
					}
					title = titleFromLoadedHistory(history);
					if (!title || isSessionIdPrefixTitle(title, sessionId)) return;
					setCachedHistoryTitle(agentId, sessionId, title);
				}
				const resolved = getOverriddenHistoryTitle(agentId, sessionId) ?? title;
				updateRows(agentId, (rows) =>
					rows.map((row) =>
						row.sessionId === sessionId ? { ...row, title: resolved } : row,
					),
				);
			})()
				.catch(() => undefined)
				.finally(() => {
					titlesLoading -= 1;
					drainTitles();
				});
		}
	};
	return (agentId: string, sessions: AcpSessionInfo[]) => {
		for (const session of sessions) {
			if (!session.title)
				titleQueue.push({ agentId, sessionId: session.sessionId });
		}
		drainTitles();
	};
}

function useHistory<T extends string | null>(
	vaults: T[],
	enabled: boolean,
	mode: "single" | "multi",
) {
	const [agents, setAgents] = useState<AgentDescriptor[]>([]);
	const [sections, setSections] = useState<HistorySection<T>[]>([]);
	const [loading, setLoading] = useState(false);
	const generationRef = useRef(0);
	const refreshRef = useRef<Promise<void> | null>(null);
	const rerunRef = useRef(false);

	const refresh = useCallback((): Promise<void> => {
		if (!isTauri()) return Promise.resolve();
		if (refreshRef.current) {
			rerunRef.current = true;
			return refreshRef.current;
		}
		const generation = generationRef.current + 1;
		generationRef.current = generation;
		const isCurrent = () => generation === generationRef.current;

		const updateSection = (
			vaultPath: T,
			agentId: string,
			update: (section: HistorySection<T>) => HistorySection<T>,
		) => {
			if (!isCurrent()) return;
			setSections((prev) =>
				prev.map((section) =>
					section.vaultPath === vaultPath && section.agent.id === agentId
						? update(section)
						: section,
				),
			);
		};

		const queueTitles =
			mode === "single"
				? createTitleQueue(vaults[0], isCurrent, (agentId, change) => {
						updateSection(vaults[0], agentId, (section) => ({
							...section,
							sessions: change(section.sessions),
						}));
					})
				: null;

		const run = (async () => {
			setLoading(true);
			try {
				const registry = await listAgents();
				if (!isCurrent()) return;
				const readyAgents = registry.agents
					.filter((agent) => agent.available)
					.sort(byDefaultThenName(registry.defaultId));
				setAgents(readyAgents);

				// Paint cached rows before any slow ACP starts. Only a single-vault
				// refresh keeps previous rows when its cache entry was evicted.
				const initial = vaults.flatMap((vaultPath) =>
					readyAgents.map((agent) => {
						const cached = cachedHarnessHistory(vaultPath, agent.id);
						return {
							vaultPath,
							agent,
							sessions: cached
								? visibleSessions(agent.id, cached.sessions)
								: null,
							loading: !isHarnessHistoryFresh(cached),
						};
					}),
				);
				setSections((prev) =>
					initial.map((section) => {
						const previous =
							mode === "single" && !section.sessions
								? prev.find((row) => row.agent.id === section.agent.id)
								: undefined;
						return {
							...section,
							sessions:
								section.sessions ??
								(previous
									? visibleSessions(section.agent.id, previous.sessions)
									: []),
						};
					}),
				);
				for (const section of initial) {
					if (!section.loading && section.sessions)
						queueTitles?.(section.agent.id, section.sessions);
				}
				await mapLimit(
					initial.filter((section) => section.loading),
					LOAD_CONCURRENCY,
					async (section) => {
						if (!isCurrent()) return;
						const entry = await fetchHarnessHistory({
							vaultPath: section.vaultPath,
							agentId: section.agent.id,
						}).catch(() => null);
						if (!isCurrent()) return;
						const nextSessions = entry
							? visibleSessions(section.agent.id, entry.sessions)
							: section.sessions;
						updateSection(section.vaultPath, section.agent.id, (current) => ({
							...current,
							sessions: nextSessions ?? current.sessions,
							loading: false,
						}));
						if (nextSessions) queueTitles?.(section.agent.id, nextSessions);
					},
				);
			} catch {
				// Keep cached sections on transient failure.
			} finally {
				if (isCurrent()) setLoading(false);
			}
		})();

		const tracked = run.finally(() => {
			if (refreshRef.current !== tracked) return;
			refreshRef.current = null;
			if (rerunRef.current) {
				rerunRef.current = false;
				void refresh();
			}
		});
		refreshRef.current = tracked;
		return tracked;
	}, [vaults, mode]);

	useEffect(() => {
		if (!enabled) return;
		void refresh();
		return () => {
			generationRef.current += 1;
			refreshRef.current = null;
			rerunRef.current = false;
			if (mode === "single") {
				setSections([]);
				setLoading(false);
			}
		};
	}, [enabled, refresh, mode]);

	useEffect(() => {
		if (!enabled) return;
		return subscribeHistoryEdits(() => {
			setSections((prev) =>
				prev.map((section) => ({
					...section,
					sessions: visibleSessions(section.agent.id, section.sessions),
				})),
			);
		});
	}, [enabled]);

	useEffect(() => {
		if (!enabled) return;
		let timer: number | undefined;
		const off = lifecycle.on("agent:registry-changed", () => {
			window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				void refresh();
			}, 150);
		});
		return () => {
			window.clearTimeout(timer);
			off();
		};
	}, [enabled, refresh]);

	return { agents, sections, loading, refresh };
}
