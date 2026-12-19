import { nanoid } from "nanoid";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type AgentDraft,
	draftKey,
	emptyDraft,
	isEmptyDraft,
	loadDraft,
	promptWithSources,
} from "@/components/mobile/agent-draft";
import { agentStorage } from "@/components/mobile/agent-storage";
import {
	appendStreamChunk,
	completeStream,
} from "@/components/mobile/chat-lines";
import type {
	AgentLine,
	AgentPermissionRequest,
	AgentStatusEvent,
} from "@/components/mobile/types";
import type {
	AcpLoadSessionResult,
	AgentFailedEvent,
	AgentPlanEvent,
	AgentResultPayload,
	AgentSessionInfoEvent,
	AgentStreamEvent,
	AgentToolEvent,
	AgentUsageEvent,
	AskUserRequest,
	ElicitationRequest,
} from "@/lib/agent/api";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import { bridgeRpc, listenBridgeEvent } from "@/lib/bridge/client";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";
import { toSafeDisposer } from "@/lib/platform/tauri-events";

type Events = {
	"agent:completed": AgentResultPayload;
	"agent:failed": AgentFailedEvent;
	"agent:session-info": AgentSessionInfoEvent;
	"agent:status": AgentStatusEvent;
	"agent:stream": AgentStreamEvent;
	"agent:usage": AgentUsageEvent;
	"agent:plan": AgentPlanEvent;
	"agent:tool": AgentToolEvent;
	"agent:permission-request": AgentPermissionRequest;
	"agent:ask-user-request": AskUserRequest;
	"agent:elicitation-request": ElicitationRequest;
};
type WireEvent = { [K in keyof Events]: [K, Events[K]] }[keyof Events];
export type PendingInput =
	| AgentPermissionRequest
	| AskUserRequest
	| ElicitationRequest;
export type ChatLine = AgentLine & {
	sources?: AgentDraft["sources"];
	details?: Activity;
};
export interface Activity {
	error?: string;
	usage?: AgentUsageEvent;
	tools: AgentToolEvent[];
	plan?: AgentPlanEvent;
	files?: string[];
	status: "running" | "completed" | "failed" | "cancelled";
}
type Run = {
	operationId: string;
	sessionId?: string;
	prompt: string;
	sources?: AgentDraft["sources"];
};

function userLine(run: Run): ChatLine {
	return {
		id: run.operationId,
		role: "user",
		text: run.prompt,
		sources: run.sources,
	};
}

function readRun(raw: string | null): Run | null {
	if (!raw) return null;
	try {
		const run = JSON.parse(raw);
		if (
			typeof run?.operationId === "string" &&
			typeof run.prompt === "string" &&
			(!run.sessionId || typeof run.sessionId === "string")
		)
			return run;
	} catch {
		/* Invalid local data is not a request. */
	}
	return null;
}

export function useMobileAgentChat({
	agentId,
	sessionId,
	onSessionId,
	connected,
	scope,
}: {
	agentId: string | null;
	sessionId: string | null;
	onSessionId: (id: string | null) => void;
	connected: boolean;
	scope: string;
}) {
	const { t } = useTranslation("mobile");
	const storage = useMemo(() => agentStorage(scope), [scope]);
	const runKey = `run:${agentId}`;
	const sessionKey = `session:${agentId}`;
	// Never use a local event id for ACP session/resume.
	const [initialSession] = useState(
		() =>
			storage.read(sessionKey) ??
			(storage.read("selected") === agentId ? sessionId : null),
	);
	const provider = useRef(initialSession);
	const [initial] = useState(() => readRun(storage.read(runKey)));
	const current = useRef<Run | null>(initial);
	const [title, setTitle] = useState("");
	const [lines, setLines] = useState<ChatLine[]>(() =>
		initial ? [userLine(initial)] : [],
	);
	const [sending, setSending] = useState(Boolean(initial));
	const [restoring, setRestoring] = useState(false);
	const [restoreError, setRestoreError] = useState<string | null>(null);
	const [uncertain, setUncertain] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [pending, setPending] = useState<PendingInput[]>([]);
	const [responding, setResponding] = useState(false);
	const [phase, setPhase] = useState<AgentStatusEvent | null>(null);
	const [activity, setActivity] = useState<Activity | null>(
		initial ? { tools: [], status: "running" } : null,
	);
	const [retry, setRetry] = useState<AgentDraft | null>(null);
	const [noSession, setNoSession] = useState(false);
	const mounted = useRef(false);
	const restoreSeq = useRef(0);
	const answered = useRef(new Set<string>());
	const early = useRef<WireEvent[]>([]);
	const restoringTarget = useRef<string | null>(null);
	const refreshing = useRef<{ run: Run; pendingIds: Set<string> } | null>(null);
	const key = useRef(draftKey(agentId, provider.current));
	const [initialDraft] = useState(() => loadDraft(storage, key.current, true));
	const [draft, setDraft] = useState(initialDraft.draft);
	const [draftError, setDraftError] = useState(false);
	const draftRef = useRef(draft);
	const updateDraft = useCallback(
		(next: AgentDraft) => {
			draftRef.current = next;
			setDraft(next);
			const saved = storage.save(
				key.current,
				isEmptyDraft(next) ? null : JSON.stringify(next),
			);
			setDraftError(!saved);
			return saved;
		},
		[storage],
	);

	useEffect(() => {
		if (initialDraft.from && updateDraft(initialDraft.draft))
			storage.save(initialDraft.from, null);
	}, [initialDraft, storage, updateDraft]);

	const remember = useCallback(
		(id: string | null, sameConversation = false) => {
			if (provider.current !== id) {
				const previous = key.current;
				key.current = draftKey(agentId, id);
				if (sameConversation && !isEmptyDraft(draftRef.current)) {
					// Follow-up text entered before the provider assigned its session id.
					if (updateDraft(draftRef.current)) storage.save(previous, null);
				} else {
					draftRef.current = loadDraft(storage, key.current).draft;
					setDraft(draftRef.current);
					setDraftError(false);
				}
			}
			provider.current = id;
			onSessionId(id);
			storage.save(sessionKey, id);
		},
		[agentId, sessionKey, storage, onSessionId, updateDraft],
	);

	const restore = useCallback(
		async (target: string, fallbackTitle = "") => {
			if (current.current || !connected || !target || !agentId) return;
			const token = ++restoreSeq.current;
			restoringTarget.current = target;
			setRestoring(true);
			setRestoreError(null);
			try {
				const history = await bridgeRpc<AcpLoadSessionResult>(
					"agent_load_session",
					{ agentId, sessionId: target },
				);
				if (!mounted.current || token !== restoreSeq.current) return;
				if (!history.sessionId || !Array.isArray(history.lines))
					throw Error(t("agentExtra.restoreFailed"));
				remember(history.sessionId);
				setTitle(displayHistoryTitle(history.title ?? "", fallbackTitle));
				setLines(
					history.lines.map((line) => ({
						id: line.id,
						role: line.kind === "user" ? "user" : "assistant",
						text: line.text,
					})),
				);
				setActivity(null);
				setRetry(null);
				setNoSession(false);
			} catch {
				if (mounted.current && token === restoreSeq.current)
					setRestoreError(target);
			} finally {
				if (mounted.current && token === restoreSeq.current) {
					setRestoring(false);
					restoringTarget.current = null;
				}
			}
		},
		[agentId, connected, remember, t],
	);

	const receive = useCallback(
		(event: WireEvent) => {
			const run = current.current;
			if (!run || !mounted.current) return;
			if (!run.sessionId) {
				if (early.current.length < 256) early.current.push(event);
				return;
			}
			const [name, data] = event;
			if (data.sessionId !== run.sessionId) return;
			switch (name) {
				case "agent:stream":
					if (data.kind === "thought") return;
					setPhase(null);
					setLines((prev) => appendStreamChunk(prev, data.chunk));
					break;
				case "agent:session-info":
					if (data.providerSessionId) remember(data.providerSessionId, true);
					if (data.title) setTitle(displayHistoryTitle(data.title));
					break;
				case "agent:status":
					if (
						["starting", "waiting-model", "reconnecting"].includes(data.phase)
					)
						setPhase(data);
					break;
				case "agent:usage":
					setActivity((a) => a && { ...a, usage: data });
					break;
				case "agent:plan":
					setActivity(
						(a) => a && { ...a, plan: data.entries.length ? data : undefined },
					);
					break;
				case "agent:tool":
					setActivity((a) => {
						if (!a) return null;
						const old = a.tools.find(
							(tool) => tool.toolCallId === data.toolCallId,
						);
						const next = {
							sessionId: data.sessionId,
							toolCallId: data.toolCallId,
							title: data.title ?? old?.title,
							kind: data.kind ?? old?.kind,
							status: data.status ?? old?.status,
						};
						return {
							...a,
							tools: [
								...a.tools.filter((tool) => tool !== old).slice(-31),
								next,
							],
						};
					});
					break;
				case "agent:permission-request":
				case "agent:ask-user-request":
				case "agent:elicitation-request":
					if (refreshing.current?.run === run)
						refreshing.current.pendingIds.add(data.requestId);
					if (!answered.current.has(data.requestId))
						setPending((items) =>
							items.some((item) => item.requestId === data.requestId)
								? items
								: [...items, data],
						);
					break;
				case "agent:completed":
				case "agent:failed": {
					current.current = null;
					setSending(false);
					setStopping(false);
					setSubmitting(false);
					setUncertain(false);
					setPhase(null);
					setPending([]);
					setResponding(false);
					if (name === "agent:completed") {
						const session = data.providerSessionId?.trim() || provider.current;
						remember(session, true);
						setNoSession(!session);
						setLines((prev) => completeStream(prev, data.content));
						const files = Array.from(
							new Set([
								...(data.changedFiles ?? []).map((f) => f.path),
								...(data.artifacts ?? []).map((f) => f.path),
							]),
						);
						setActivity(
							(a) =>
								a && {
									...a,
									files,
									status:
										data.stopReason === "cancelled" ? "cancelled" : "completed",
								},
						);
					} else {
						setLines((prev) => completeStream(prev, ""));
						setRetry({ text: run.prompt, sources: run.sources ?? [] });
						setActivity(
							(a) =>
								a && {
									...a,
									status: "failed",
									error: data.error || t("agent.failed"),
								},
						);
					}
					storage.save(runKey, null);
					break;
				}
			}
		},
		[remember, storage, runKey, t],
	);

	const recover = useCallback(async () => {
		const run = current.current;
		if (!run || !connected || refreshing.current?.run === run) return;
		const pendingIds = new Set<string>();
		refreshing.current = { run, pendingIds };
		try {
			const snapshot = await bridgeRpc<{
				sessionId: string;
				events: WireEvent[];
			}>("agent_run_state", {
				operationId: run.operationId,
				sessionId: run.sessionId,
			});
			if (!mounted.current || current.current !== run) return;
			if (!snapshot.sessionId || !Array.isArray(snapshot.events)) throw Error();
			run.sessionId = snapshot.sessionId;
			storage.save(runKey, JSON.stringify(run));
			setUncertain(false);
			setSubmitting(false);
			// Reconcile unordered snapshots with requests received during the RPC.
			for (const [, data] of snapshot.events) {
				if ("requestId" in data) pendingIds.add(data.requestId);
			}
			setPending((items) =>
				items.filter((item) => pendingIds.has(item.requestId)),
			);
			for (const event of snapshot.events) receive(event);
			for (const event of early.current.splice(0)) receive(event);
		} catch {
			if (mounted.current && current.current === run) setUncertain(true);
		} finally {
			if (refreshing.current?.run === run) refreshing.current = null;
		}
	}, [connected, receive, runKey, storage]);

	useEffect(() => {
		mounted.current = true;
		let active = true;
		const names = [
			"agent:stream",
			"agent:status",
			"agent:completed",
			"agent:failed",
			"agent:session-info",
			"agent:plan",
			"agent:tool",
			"agent:usage",
			"agent:permission-request",
			"agent:elicitation-request",
			"agent:ask-user-request",
		] as const;
		const disposers = names.map((name) =>
			toSafeDisposer(
				listenBridgeEvent<Events[typeof name]>(name, (data) => {
					if (active) receive([name, data] as WireEvent);
				}),
			),
		);
		return () => {
			mounted.current = false;
			active = false;
			restoreSeq.current++;
			for (const off of disposers) off();
		};
	}, [receive]);

	useEffect(() => {
		if (!connected) {
			if (current.current) setUncertain(true);
			restoreSeq.current++;
			restoringTarget.current = null;
			setRestoring(false);
			return;
		}
		if (current.current) void recover();
		else if (provider.current) void restore(provider.current);
		const resume = () => {
			if (document.visibilityState === "visible" && current.current)
				void recover();
		};
		document.addEventListener("visibilitychange", resume);
		return () => document.removeEventListener("visibilitychange", resume);
	}, [connected, recover, restore]);

	// A cancellation receipt only confirms that the host signalled the run.
	// Allow recovery instead of leaving the composer disabled indefinitely
	// when a provider exits without a terminal event.
	useEffect(() => {
		if (!stopping) return;
		const timer = window.setTimeout(() => {
			setStopping(false);
			setUncertain(true);
		}, 15000);
		return () => window.clearTimeout(timer);
	}, [stopping]);

	const clearSession = () => {
		restoreSeq.current++;
		restoringTarget.current = null;
		current.current = null;
		storage.save(runKey, null);
		remember(null);
		setTitle("");
		setLines([]);
		setActivity(null);
		setPhase(null);
		setPending([]);
		setRetry(null);
		setRestoreError(null);
		setSending(false);
		setSubmitting(false);
		setRestoring(false);
		setNoSession(false);
		setUncertain(false);
		setStopping(false);
		setResponding(false);
	};

	const respond = async (
		input: PendingInput,
		body: Record<string, unknown>,
	) => {
		const run = current.current;
		if (
			!run ||
			responding ||
			stopping ||
			!pending.includes(input) ||
			!connected ||
			uncertain ||
			answered.current.has(input.requestId) ||
			run.sessionId !== input.sessionId
		)
			return false;
		answered.current.add(input.requestId);
		setResponding(true);
		try {
			const method =
				"fields" in input
					? "agent_respond_elicitation"
					: "questions" in input
						? "agent_respond_ask_user"
						: "agent_respond_permission";
			const result = await bridgeRpc<{ resolved: boolean }>(method, {
				requestId: input.requestId,
				...body,
			});
			if (!mounted.current || run !== current.current) return false;
			setPending((items) =>
				items.filter((item) => item.requestId !== input.requestId),
			);
			if (!result?.resolved) notifyError(t("agentExtra.expired"));
			return true;
		} catch (error) {
			if (mounted.current && run === current.current) {
				answered.current.delete(input.requestId);
				notifyError(errorText(error));
				setUncertain(true);
				void recover();
			}
			return false;
		} finally {
			if (mounted.current && run === current.current) setResponding(false);
		}
	};

	const stop = async () => {
		const run = current.current;
		if (!run?.sessionId || !connected || stopping) return;
		setStopping(true);
		try {
			await bridgeRpc("agent_cancel_run", { sessionId: run.sessionId });
			if (mounted.current && current.current === run) void recover();
		} catch (error) {
			if (mounted.current && current.current === run) {
				setStopping(false);
				setUncertain(true);
				notifyError(errorText(error));
			}
		}
	};

	const send = async () => {
		const prompt = draft.text.trim();
		if (
			!agentId ||
			!prompt ||
			current.current ||
			restoringTarget.current ||
			restoreError ||
			noSession ||
			!connected
		)
			return false;
		const run: Run = { operationId: nanoid(), prompt, sources: draft.sources };
		current.current = run;
		storage.save(runKey, JSON.stringify(run));
		updateDraft(emptyDraft);
		early.current = [];
		answered.current.clear();
		setRetry(null);
		setSending(true);
		setSubmitting(true);
		setActivity({ tools: [], status: "running" });
		setLines((prev) => {
			const last = prev.at(-1);
			const history =
				activity && last
					? [...prev.slice(0, -1), { ...last, details: activity }]
					: prev;
			return [...history, userLine(run)];
		});
		try {
			const result = await bridgeRpc<{ sessionId: string }>("agent_run_once", {
				agentId,
				prompt: promptWithSources(draft),
				operationId: run.operationId,
				sessionId: provider.current ?? undefined,
				permissionMode: "ask",
			});
			if (!mounted.current || current.current !== run) return false;
			if (!result.sessionId) throw Error(t("agentExtra.noRun"));
			run.sessionId = result.sessionId;
			storage.save(runKey, JSON.stringify(run));
			setSubmitting(false);
			for (const event of early.current.splice(0)) receive(event);
			return true;
		} catch {
			if (mounted.current && current.current === run) {
				setSubmitting(false);
				setUncertain(true);
				void recover();
			}
			return false;
		}
	};

	return {
		providerId: provider.current,
		title:
			title ||
			displayHistoryTitle(
				lines.find((line) => line.role === "user")?.text ?? "",
			),
		draft,
		updateDraft,
		draftError,
		clearRetry: () => setRetry(null),
		deleteSessionDraft: (id: string) =>
			storage.save(draftKey(agentId, id), null),
		lines,
		sending,
		stopping,
		submitting,
		restoring,
		restoreError,
		pending,
		responding,
		phase,
		activity,
		retry,
		uncertain,
		noSession,
		restore,
		send,
		stop,
		recover,
		clearSession,
		respond,
	};
}
