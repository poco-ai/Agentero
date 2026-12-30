/**
 * High-level session & message actions for AgentPanel:
 *  - Fork (native ACP `session/fork` with context-seeded fallback, mid-thread
 *    from user/assistant message, or `/fork` slash command)
 *  - Archive / Unarchive with Undo toast
 *  - Copy Markdown (single message, multi-selected batch, or full session)
 *  - Save to Vault Note dialog state
 *  - Dynamic Role / Agent switch & favorite agent cycling
 *  - Open Subagent child session / return to parent session
 */

import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useAgentSessionScope } from "@/hooks/use-agent-scope";
import { type AgentRolePreset, agentRolesStore } from "@/lib/agent/agent-roles";
import type { AgentSessionRecord } from "@/lib/agent/agent-session-store";
import { type AcpDeleteSessionResult, forkSession } from "@/lib/agent/api";
import type { AgentOption, ChatLine } from "@/lib/agent/chat-state";
import { setUserHistoryTitle } from "@/lib/agent/history-title-cache";
import { messageSelectionStore } from "@/lib/agent/message-selection-store";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import {
	lookupSessionMeta,
	sessionMetaKey,
	sessionMetaStore,
} from "@/lib/agent/session-meta-store";
import { sessionHistoryItem } from "@/lib/agent/session-ref";
import { formatTranscriptAsMarkdown } from "@/lib/agent/transcript-markdown";
import { persistSessionTurnMarkups } from "@/lib/agent/turn-markup-persistence";
import { zenStore } from "@/lib/agent/zen-store";
import { toVaultRelative } from "@/lib/core/path";
import { copyTextToClipboard } from "@/lib/platform/clipboard";
import { focusAgentComposer } from "@/lib/workspace/agent/composer-focus";
import { focusOwnedAgentSession } from "@/lib/workspace/agent/open-owned-session";

/** A fork or sub-agent continues its parent's papers, so both papers keep listing it. */
function inheritSessionPapers(
	childKey: string,
	parentAgentId: string | null | undefined,
	parentDurableId: string | null | undefined,
): void {
	if (!childKey || !parentDurableId) return;
	const parent = lookupSessionMeta(
		sessionMetaStore.getState().entries,
		parentAgentId,
		parentDurableId,
	);
	for (const paper of parent?.papers ?? []) {
		sessionMetaStore.getState().addSessionPaper(childKey, paper);
	}
}

export type SaveNoteDraft = {
	defaultTitle: string;
	content: (opts: { includeReasoning: boolean }) => string;
	showReasoningOption: boolean;
};

export type UseAgentPanelActionsOptions = {
	vaultPath: string | null;
	selectedPath: string | null;
	selectedPaperTitle: string | null;
	workspace: boolean;
	activeTabId: string;
	selected: AgentOption | undefined;
	selectedAgentId: string | null;
	modelId: string | null;
	options: AgentOption[];
	selectAgent: (
		opt: AgentOption,
		opts?: { preserveConversation?: boolean },
	) => Promise<void>;
	onComposerTextChange: (text: string) => void;
	removeHistorySession: (
		session: AgentSessionRecord,
	) => Promise<AcpDeleteSessionResult>;
	newConversation: () => void;
	onOpenSource?: (source: string) => void;
};

export function useAgentPanelActions({
	vaultPath,
	selectedPath,
	selectedPaperTitle,
	workspace,
	activeTabId,
	selected,
	selectedAgentId,
	modelId,
	options,
	selectAgent,
	onComposerTextChange,
	removeHistorySession,
	newConversation,
	onOpenSource,
}: UseAgentPanelActionsOptions) {
	const { t } = useTranslation("agent");
	const { store: sessionStore, scopeId } = useAgentSessionScope();
	const [saveNoteDraft, setSaveNoteDraft] = useState<SaveNoteDraft | null>(
		null,
	);

	const selectionScopeKey = `${scopeId ?? "rail"}:${activeTabId}`;

	const getActiveSession = useCallback((): AgentSessionRecord | null => {
		const state = sessionStore.getState();
		return state.sessions.find((s) => s.id === state.activeTabId) ?? null;
	}, [sessionStore]);

	const getActiveLines = useCallback((): ChatLine[] => {
		const state = sessionStore.getState();
		if (state.activeTabId === "draft") return state.draftLines;
		return state.sessions.find((s) => s.id === state.activeTabId)?.lines ?? [];
	}, [sessionStore]);

	const paperRelPath =
		vaultPath && selectedPath ? toVaultRelative(vaultPath, selectedPath) : null;

	const buildMarkdownForLines = useCallback(
		(
			lines: ChatLine[],
			opts?: {
				title?: string;
				includeReasoning?: boolean;
				includeFrontmatter?: boolean;
				selectedIds?: ReadonlySet<string> | null;
			},
		) => {
			const session = getActiveSession();
			return formatTranscriptAsMarkdown(lines, {
				title:
					opts?.title ||
					displayHistoryTitle(session?.title ?? "", "") ||
					t("zen.untitled"),
				agentName: session?.agentName || selected?.name || t("defaultName"),
				modelId,
				paperTitle: selectedPaperTitle,
				paperRelPath,
				includeReasoning: opts?.includeReasoning ?? false,
				includeFrontmatter: opts?.includeFrontmatter ?? false,
				selectedIds: opts?.selectedIds ?? null,
			});
		},
		[
			getActiveSession,
			modelId,
			paperRelPath,
			selected?.name,
			selectedPaperTitle,
			t,
		],
	);

	const handleRenameSession = useCallback(
		(nextTitle: string) => {
			const trimmed = nextTitle.trim();
			const session = getActiveSession();
			if (!trimmed || !session) return;
			const durableId = session.providerSessionId?.trim() || session.id;
			setUserHistoryTitle(session.agentId, durableId, trimmed);
			if (durableId !== session.id) {
				setUserHistoryTitle(session.agentId, session.id, trimmed);
			}
			sessionStore
				.getState()
				.setSessions((prev) =>
					prev.map((item) =>
						item.id === session.id
							? { ...item, title: trimmed, titleLocked: true }
							: item,
					),
				);
		},
		[getActiveSession, sessionStore],
	);

	const openForkedConversation = useCallback(
		(params: {
			sourceSession: AgentSessionRecord | null;
			slicedLines: ChatLine[];
			nativeSessionId: string | null;
			restorePrompt?: string;
		}) => {
			const { sourceSession, slicedLines, nativeSessionId, restorePrompt } =
				params;
			const agentId =
				sourceSession?.agentId || selectedAgentId || selected?.id || "";
			const agentName =
				sourceSession?.agentName || selected?.name || t("defaultName");
			const baseTitle =
				displayHistoryTitle(sourceSession?.title ?? "", "") ||
				t("zen.untitled");
			const forkTitle = `${baseTitle} (${t("fork.badge")})`;
			const newId =
				nativeSessionId ||
				`fork-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
			const forkedRecord: AgentSessionRecord = {
				id: newId,
				agentId,
				agentName,
				source: "local",
				title: forkTitle,
				titleLocked: true,
				startedAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				lines: slicedLines.map((line) => structuredClone(line)),
				status: "completed",
				providerSessionId: nativeSessionId,
				resumeable: Boolean(nativeSessionId),
			};

			const sourceDurableId =
				sourceSession?.providerSessionId?.trim() || sourceSession?.id || "";
			if (sourceDurableId) {
				sessionMetaStore
					.getState()
					.setForkOrigin(sessionMetaKey(agentId, newId), sourceDurableId);
			}
			if (vaultPath) {
				sessionMetaStore
					.getState()
					.setSessionVault(sessionMetaKey(agentId, newId), vaultPath);
			}
			// A local-only fork has no durable id to restore, so an edge would only
			// produce a row that can never open. Its first turn binds it properly.
			if (nativeSessionId) {
				inheritSessionPapers(
					sessionMetaKey(agentId, newId),
					sourceSession?.agentId ?? agentId,
					sourceDurableId,
				);
				persistSessionTurnMarkups(agentId, newId, forkedRecord.lines);
			}

			if (workspace) {
				const slotId = zenStore.getState().addSlot({
					sessions: [forkedRecord],
					activeTabId: newId,
					agentId,
					agentName,
					agentTemplate: selected?.template ?? "custom",
					vaultPath,
				});
				if (restorePrompt) {
					setTimeout(() => {
						onComposerTextChange(restorePrompt);
						focusAgentComposer();
					}, 60);
				} else {
					focusAgentComposer();
				}
				return slotId;
			}

			sessionStore.getState().upsertSession(forkedRecord, { activate: true });
			if (restorePrompt) {
				onComposerTextChange(restorePrompt);
			}
			focusAgentComposer();
			return newId;
		},
		[
			onComposerTextChange,
			selected?.id,
			selected?.name,
			selected?.template,
			selectedAgentId,
			sessionStore,
			t,
			vaultPath,
			workspace,
		],
	);

	const forkConversation = useCallback(
		async (
			session: AgentSessionRecord | null,
			lines: ChatLine[],
			boundary?: number,
			restorePrompt?: string,
		) => {
			let nativeSessionId: string | null = null;
			const providerId = session?.providerSessionId?.trim();
			// A message fork must stop before the next user turn. When no
			// exact boundary exists, keep the local context-seeded behavior.
			const canFork =
				boundary === undefined ||
				(boundary > 0 && lines[boundary]?.kind === "user");
			if (canFork && providerId && session?.agentId) {
				try {
					const res = await forkSession({
						agentId: session.agentId,
						sessionId: providerId,
						vaultPath: vaultPath ?? undefined,
						beforeUser:
							boundary === undefined
								? undefined
								: lines
										.slice(0, boundary + 1)
										.flatMap((line) =>
											line.kind === "user" ? [line.text] : [],
										),
					});
					if (res.native && res.sessionId) nativeSessionId = res.sessionId;
				} catch {
					// Graceful fallback to context-seeded fork.
				}
				if (getActiveSession()?.id !== session.id) return;
			}
			openForkedConversation({
				sourceSession: session,
				slicedLines: boundary === undefined ? lines : lines.slice(0, boundary),
				nativeSessionId,
				restorePrompt,
			});
			toast.success(
				nativeSessionId ? t("fork.createdNative") : t("fork.created"),
			);
		},
		[getActiveSession, openForkedConversation, t, vaultPath],
	);

	const handleForkSession = useCallback(async () => {
		const lines = getActiveLines();
		if (lines.length) await forkConversation(getActiveSession(), lines);
	}, [forkConversation, getActiveLines, getActiveSession]);

	const handleForkFromMessage = useCallback(
		(lineId: string, kind: "user" | "agent") => {
			const lines = getActiveLines();
			const idx = lines.findIndex((line) => line.id === lineId);
			const target = lines[idx];
			if (!target || target.kind !== kind) return;
			void forkConversation(
				getActiveSession(),
				lines,
				kind === "user" ? idx : idx + 1,
				target.kind === "user" ? (target.markup ?? target.text) : undefined,
			);
		},
		[forkConversation, getActiveLines, getActiveSession],
	);

	const handleCopySessionMarkdown = useCallback(() => {
		const lines = getActiveLines();
		if (!lines.length) return;
		const md = buildMarkdownForLines(lines, { includeFrontmatter: false });
		void copyTextToClipboard(md, {
			successMessage: t("copied"),
			errorMessage: t("copyFailed"),
		});
	}, [buildMarkdownForLines, getActiveLines, t]);

	const handleCopySelectedMarkdown = useCallback(
		(selectedIds: ReadonlySet<string>) => {
			const lines = getActiveLines();
			const md = buildMarkdownForLines(lines, {
				includeFrontmatter: false,
				selectedIds,
			});
			return copyTextToClipboard(md, { errorMessage: t("copyFailed") });
		},
		[buildMarkdownForLines, getActiveLines, t],
	);

	const handleSaveSessionToNote = useCallback(() => {
		const session = getActiveSession();
		const lines = getActiveLines();
		if (!lines.length) return;
		const title =
			displayHistoryTitle(session?.title ?? "", "") || t("zen.untitled");
		setSaveNoteDraft({
			defaultTitle: title,
			showReasoningOption: true,
			content: ({ includeReasoning }) =>
				buildMarkdownForLines(lines, {
					title,
					includeReasoning,
					includeFrontmatter: true,
				}),
		});
	}, [buildMarkdownForLines, getActiveLines, getActiveSession, t]);

	const handleSaveMessageToNote = useCallback(
		(lineId: string) => {
			const session = getActiveSession();
			const lines = getActiveLines();
			const idx = lines.findIndex((line) => line.id === lineId);
			if (idx < 0) return;
			// Include the preceding user question if saving an assistant reply.
			const ids = new Set<string>([lineId]);
			if (
				lines[idx]?.kind === "agent" &&
				idx > 0 &&
				lines[idx - 1]?.kind === "user"
			) {
				ids.add(lines[idx - 1].id);
			}
			const title =
				displayHistoryTitle(session?.title ?? "", "") || t("zen.untitled");
			setSaveNoteDraft({
				defaultTitle: title,
				showReasoningOption: true,
				content: ({ includeReasoning }) =>
					buildMarkdownForLines(lines, {
						title,
						includeReasoning,
						includeFrontmatter: true,
						selectedIds: ids,
					}),
			});
		},
		[buildMarkdownForLines, getActiveLines, getActiveSession, t],
	);

	const handleSaveSelectedToNote = useCallback(
		(selectedIds: ReadonlySet<string>) => {
			const session = getActiveSession();
			const lines = getActiveLines();
			const idsCopy = new Set(selectedIds);
			const title =
				displayHistoryTitle(session?.title ?? "", "") || t("zen.untitled");
			setSaveNoteDraft({
				defaultTitle: title,
				showReasoningOption: true,
				content: ({ includeReasoning }) =>
					buildMarkdownForLines(lines, {
						title,
						includeReasoning,
						includeFrontmatter: true,
						selectedIds: idsCopy,
					}),
			});
			messageSelectionStore.getState().clear();
		},
		[buildMarkdownForLines, getActiveLines, getActiveSession, t],
	);

	const handleEnterSelectMode = useCallback(
		(initialLineId?: string) => {
			messageSelectionStore.getState().enter(selectionScopeKey, initialLineId);
		},
		[selectionScopeKey],
	);

	const handleArchiveSession = useCallback(() => {
		const session = getActiveSession();
		if (!session) return;
		const durableId = session.providerSessionId?.trim() || session.id;
		const key = sessionMetaKey(session.agentId, durableId);
		sessionMetaStore.getState().archiveSession(key);

		if (workspace && scopeId?.startsWith("zen:")) {
			const slotId = scopeId.slice(4);
			zenStore.getState().closeSlotSession(slotId, session.id);
		} else {
			newConversation();
		}

		toast(t("archive.archived"), {
			action: {
				label: t("archive.undo"),
				onClick: () => {
					sessionMetaStore.getState().unarchiveSession(key);
				},
			},
		});
	}, [getActiveSession, newConversation, scopeId, t, workspace]);

	const handleUnarchiveSession = useCallback(() => {
		const session = getActiveSession();
		if (!session) return;
		const durableId = session.providerSessionId?.trim() || session.id;
		const key = sessionMetaKey(session.agentId, durableId);
		sessionMetaStore.getState().unarchiveSession(key);
		toast.success(t("archive.restored"));
	}, [getActiveSession, t]);

	const handleDeleteActiveSession = useCallback(async () => {
		const session = getActiveSession();
		if (!session || session.id !== activeTabId) return;
		const result = await removeHistorySession(session);
		if (workspace && scopeId?.startsWith("zen:")) {
			const state = sessionStore.getState();
			if (!state.sessions.length && state.activeTabId === "draft") {
				zenStore.getState().removeSlot(scopeId.slice(4));
			} else if (state.activeTabId === "draft" && state.sessions[0]) {
				state.setActiveTabId(state.sessions[0].id);
			}
		}
		return result;
	}, [
		activeTabId,
		getActiveSession,
		removeHistorySession,
		scopeId,
		sessionStore,
		workspace,
	]);

	const handleOpenChildSession = useCallback(
		(childSessionId: string, label: string) => {
			const parent = getActiveSession();
			const agentId = parent?.agentId || selectedAgentId || "";
			const agentName = parent?.agentName || selected?.name || t("defaultName");
			if (!agentId || !childSessionId) return;
			const parentDurableId =
				parent?.providerSessionId?.trim() || parent?.id || null;
			if (parentDurableId) {
				sessionMetaStore
					.getState()
					.setParentSession(
						sessionMetaKey(agentId, childSessionId),
						parentDurableId,
					);
			}
			inheritSessionPapers(
				sessionMetaKey(agentId, childSessionId),
				parent?.agentId ?? agentId,
				parentDurableId,
			);
			const history = {
				id: childSessionId,
				agentId,
				agentName,
				title: label || t("subagents.task"),
				startedAt: new Date().toISOString(),
				providerSessionId: childSessionId,
				vaultPath,
			};
			if (focusOwnedAgentSession(sessionHistoryItem(history))) return;
			zenStore.getState().addSlot({
				agentId,
				agentName,
				agentTemplate: selected?.template ?? "custom",
				vaultPath,
				history,
			});
		},
		[
			getActiveSession,
			selected?.name,
			selected?.template,
			selectedAgentId,
			t,
			vaultPath,
		],
	);

	const handleReturnToParent = useCallback(
		(parentSessionId: string) => {
			const current = getActiveSession();
			const agentId = current?.agentId || selectedAgentId || "";
			const agentName =
				current?.agentName || selected?.name || t("defaultName");
			if (!agentId || !parentSessionId) return;
			const history = {
				id: parentSessionId,
				agentId,
				agentName,
				title: t("zen.untitled"),
				startedAt: new Date().toISOString(),
				providerSessionId: parentSessionId,
				vaultPath,
			};
			if (focusOwnedAgentSession(sessionHistoryItem(history))) return;
			zenStore.getState().addSlot({
				agentId,
				agentName,
				agentTemplate: selected?.template ?? "custom",
				vaultPath,
				history,
			});
		},
		[
			getActiveSession,
			selected?.name,
			selected?.template,
			selectedAgentId,
			t,
			vaultPath,
		],
	);

	const handleSelectRole = useCallback(
		async (role: AgentRolePreset | null, resolvedAgent: AgentOption | null) => {
			const roleKey = activeTabId || "draft";
			agentRolesStore.getState().setSessionRole(roleKey, role?.id ?? null);
			if (resolvedAgent && resolvedAgent.id !== selectedAgentId) {
				await selectAgent(resolvedAgent, { preserveConversation: true });
			}
			if (role) {
				toast.success(
					t("roles.activated", {
						role: role.name,
						agent: resolvedAgent?.name ?? selected?.name ?? t("defaultName"),
					}),
				);
			}
		},
		[activeTabId, selectAgent, selected?.name, selectedAgentId, t],
	);

	const handleCycleAgent = useCallback(
		(direction: 1 | -1 = 1) => {
			if (options.length < 2) return;
			const favIds = agentRolesStore.getState().favoriteAgentIds;
			const favPool = options.filter((o) => o.id && favIds.includes(o.id));
			const pool = favPool.length >= 2 ? favPool : options;
			const currentIndex = pool.findIndex((o) => o.id === selectedAgentId);
			const nextIndex =
				currentIndex < 0
					? 0
					: (currentIndex + direction + pool.length) % pool.length;
			const next = pool[nextIndex];
			if (next) {
				void selectAgent(next, { preserveConversation: true });
			}
		},
		[options, selectAgent, selectedAgentId],
	);

	const handleOpenSavedNote = useCallback(
		(absPath: string) => {
			onOpenSource?.(absPath);
		},
		[onOpenSource],
	);

	return {
		selectionScopeKey,
		saveNoteDraft,
		setSaveNoteDraft,
		handleRenameSession,
		handleForkSession,
		handleForkFromMessage,
		handleCopySessionMarkdown,
		handleCopySelectedMarkdown,
		handleSaveSessionToNote,
		handleSaveMessageToNote,
		handleSaveSelectedToNote,
		handleEnterSelectMode,
		handleArchiveSession,
		handleUnarchiveSession,
		handleDeleteActiveSession,
		handleOpenChildSession,
		handleReturnToParent,
		handleSelectRole,
		handleCycleAgent,
		handleOpenSavedNote,
	};
}
