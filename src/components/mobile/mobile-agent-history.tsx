import { Check, LoaderCircle, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";
import { bridgeRpc } from "@/lib/bridge/client";
import { errorText } from "@/lib/core/error";
import { notifyError } from "@/lib/platform/notify";
import { MobileSheet } from "./mobile-sheet";
import type {
	AcpDeleteSessionResult,
	AcpListSessionsResult,
	AcpSessionInfo,
} from "./types";

function groupSessions(
	sessions: AcpSessionInfo[],
	locale: string,
	undated: string,
) {
	const groups = new Map<
		string,
		{ id: string; title: string; time: string }[]
	>();
	if (!sessions.length) return groups;
	const day = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
	const clock = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
	const rows = sessions
		.map((session) => ({
			...session,
			date: Date.parse(session.updatedAt ?? ""),
		}))
		.sort((a, b) => (b.date || 0) - (a.date || 0));
	for (const session of rows) {
		const date = Number.isFinite(session.date)
			? day.format(session.date)
			: undated;
		const rows = groups.get(date) ?? [];
		rows.push({
			id: session.sessionId,
			title: displayHistoryTitle(
				session.title ?? "",
				session.sessionId.slice(0, 8),
			),
			time: Number.isFinite(session.date) ? clock.format(session.date) : "",
		});
		groups.set(date, rows);
	}
	return groups;
}

export function MobileAgentHistory({
	open,
	agentId,
	currentSessionId,
	onOpenChange,
	onPick,
	onDeleted,
}: {
	open: boolean;
	agentId: string | null;
	currentSessionId: string | null;
	onOpenChange: (open: boolean) => void;
	onPick: (sessionId: string, title: string) => void;
	onDeleted: (sessionId: string) => void;
}) {
	const { t, i18n } = useTranslation(["mobile", "common"]);
	const [result, setResult] = useState<AcpListSessionsResult | "failed" | null>(
		null,
	);
	const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const hiddenIds = useRef(new Set<string>());

	useEffect(() => {
		if (!open) {
			setResult(null);
			setDeleteTarget(null);
			return;
		}
		if (!agentId || result) return;
		let active = true;
		void bridgeRpc<AcpListSessionsResult>("agent_list_sessions", { agentId })
			.then((next) => {
				if (active) setResult(next);
			})
			.catch(() => {
				if (active) setResult("failed");
			});
		return () => {
			active = false;
		};
	}, [agentId, open, result]);

	const confirmDelete = async () => {
		if (!deleteTarget || deleting) return;
		setDeleting(true);
		try {
			const deleted = await bridgeRpc<AcpDeleteSessionResult>(
				"agent_delete_session",
				{
					agentId,
					sessionId: deleteTarget,
				},
			);
			hiddenIds.current.add(deleteTarget);
			setDeleteTarget(null);
			onDeleted(deleteTarget);
			if (deleted.agentError) {
				notifyError(t("agent.historyDeleteAgentFailed"), {
					description: deleted.agentError,
				});
			}
		} catch (error) {
			notifyError(errorText(error) || t("agent.historyDeleteFailed"));
		} finally {
			setDeleting(false);
		}
	};

	const sessions =
		result && result !== "failed"
			? result.sessions.filter(
					(session) => !hiddenIds.current.has(session.sessionId),
				)
			: [];
	const groups = groupSessions(
		sessions,
		i18n.language,
		t("agentDesign.undated"),
	);
	return (
		<MobileSheet
			open={open}
			onOpenChange={(next) => !deleting && onOpenChange(next)}
			onBack={() => {
				if (deleting) return false;
				onOpenChange(false);
			}}
			title={t("agent.history")}
			fullScreen
			className="gap-5 [overflow-wrap:anywhere]"
		>
			{!result ? (
				<div className="grid place-items-center py-6">
					<LoaderCircle
						className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none"
						aria-label={t("agent.restoring")}
					/>
				</div>
			) : result === "failed" ? (
				<>
					<p role="alert">{t("agentExtra.historyFailed")}</p>
					<Button
						className="min-h-11"
						variant="outline"
						onClick={() => setResult(null)}
					>
						{t("agentExtra.refresh")}
					</Button>
				</>
			) : !result.supported || !groups.size ? (
				<p className="py-2 text-muted-foreground">
					{result.supported
						? t("agent.historyEmpty")
						: t("agent.historyUnsupported")}
				</p>
			) : (
				[...groups].map(([day, rows]) => (
					<section key={day}>
						<h3 className="font-medium text-muted-foreground">{day}</h3>
						<ul className="divide-y">
							{rows.map(({ id, title, time }) => (
								<li key={id}>
									<div className="flex items-center gap-2">
										<button
											type="button"
											className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-3 text-left active:opacity-50"
											aria-current={currentSessionId === id}
											disabled={deleting}
											onClick={() => onPick(id, title)}
										>
											<span className="min-w-0 flex-1">
												<span className="line-clamp-2 text-base">{title}</span>
												{time && (
													<span className="text-muted-foreground tabular-nums">
														{time}
													</span>
												)}
											</span>
											{currentSessionId === id && (
												<Check
													aria-hidden
													className="size-5 shrink-0 text-primary"
												/>
											)}
										</button>
										<Button
											size="icon"
											variant="ghost"
											className="size-11 rounded-full text-muted-foreground aria-expanded:text-destructive"
											aria-label={`${t("agent.historyDelete")} ${title}`}
											aria-expanded={deleteTarget === id}
											disabled={deleting}
											onClick={() =>
												setDeleteTarget(deleteTarget === id ? null : id)
											}
										>
											<Trash2 className="size-5" aria-hidden />
										</Button>
									</div>
									{deleteTarget === id && (
										<div className="grid gap-2 pb-3">
											<p className="font-medium text-base">
												{t("agentDesign.confirmDelete", { title })}
											</p>
											<div className="flex flex-wrap gap-2">
												<Button
													className="h-auto min-h-11 flex-1 whitespace-normal"
													variant="outline"
													disabled={deleting}
													onClick={() => setDeleteTarget(null)}
												>
													{t("common:cancel")}
												</Button>
												<Button
													className="h-auto min-h-11 flex-1 whitespace-normal"
													variant="destructive"
													disabled={deleting}
													onClick={() => void confirmDelete()}
												>
													{t("agent.historyDelete")}
												</Button>
											</div>
										</div>
									)}
								</li>
							))}
						</ul>
					</section>
				))
			)}
		</MobileSheet>
	);
}
