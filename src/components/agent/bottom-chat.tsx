import type { TFunction } from "i18next";
import { Check, ChevronDown, Plus } from "lucide-react";
import {
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useAgentSessionStore } from "@/hooks/use-agent-scope";
import {
	type AgentSessionRecord,
	getActiveLines,
} from "@/lib/agent/agent-session-store";
import { displayHistoryTitle } from "@/lib/agent/prompt-display";

export type BottomMode = "minimized" | "compact" | "editing" | "conversation";

const HOVER_SHOW_DELAY_MS = 280;
const HOVER_HIDE_DELAY_MS = 180;

export function useBottomChat(
	bottom: boolean,
	body: RefObject<HTMLDivElement | null>,
	running = false,
	activeTabId = "draft",
) {
	const [mode, setMode] = useState<BottomMode>("compact");
	const [hoverBarOpen, setHoverBarOpen] = useState(false);
	const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
	const showTimerRef = useRef<number | null>(null);
	const hideTimerRef = useRef<number | null>(null);
	const clearHoverTimers = useCallback(() => {
		if (showTimerRef.current != null) {
			window.clearTimeout(showTimerRef.current);
			showTimerRef.current = null;
		}
		if (hideTimerRef.current != null) {
			window.clearTimeout(hideTimerRef.current);
			hideTimerRef.current = null;
		}
	}, []);
	useEffect(() => clearHoverTimers, [clearHoverTimers]);
	const hasConversation = useAgentSessionStore((s) => {
		if (!bottom) return false;
		return getActiveLines(s.sessions, s.activeTabId, s.draftLines).length > 0;
	});
	// Auto-expand upward when the active run finishes outputting.
	const prevRunRef = useState<{ tabId: string; running: boolean }>(() => ({
		tabId: activeTabId,
		running,
	}))[0];
	useEffect(() => {
		const sameTab = prevRunRef.tabId === activeTabId;
		const finished = bottom && sameTab && prevRunRef.running && !running;
		prevRunRef.tabId = activeTabId;
		prevRunRef.running = running;
		if (finished) {
			clearHoverTimers();
			setHoverBarOpen(false);
			setSessionMenuOpen(false);
			setMode("conversation");
		}
	}, [bottom, activeTabId, running, prevRunRef, clearHoverTimers]);
	const onDockPointerEnter = useCallback(() => {
		if (!bottom || mode !== "compact") return;
		if (hideTimerRef.current != null) {
			window.clearTimeout(hideTimerRef.current);
			hideTimerRef.current = null;
		}
		if (hoverBarOpen || showTimerRef.current != null) return;
		showTimerRef.current = window.setTimeout(() => {
			showTimerRef.current = null;
			setHoverBarOpen(true);
		}, HOVER_SHOW_DELAY_MS);
	}, [bottom, mode, hoverBarOpen]);
	const onDockPointerLeave = useCallback(() => {
		if (showTimerRef.current != null) {
			window.clearTimeout(showTimerRef.current);
			showTimerRef.current = null;
		}
		if (sessionMenuOpen) return;
		if (hideTimerRef.current != null) {
			window.clearTimeout(hideTimerRef.current);
		}
		hideTimerRef.current = window.setTimeout(() => {
			hideTimerRef.current = null;
			setHoverBarOpen(false);
		}, HOVER_HIDE_DELAY_MS);
	}, [sessionMenuOpen]);
	const onSessionMenuOpenChange = useCallback((open: boolean) => {
		setSessionMenuOpen(open);
		if (open) {
			if (hideTimerRef.current != null) {
				window.clearTimeout(hideTimerRef.current);
				hideTimerRef.current = null;
			}
			setHoverBarOpen(true);
		}
	}, []);
	const collapse = useCallback(() => {
		clearHoverTimers();
		setHoverBarOpen(false);
		setSessionMenuOpen(false);
		const active = document.activeElement;
		if (active instanceof HTMLElement && body.current?.contains(active))
			active.blur();
		setMode("compact");
	}, [body, clearHoverTimers]);
	const minimize = useCallback(() => {
		clearHoverTimers();
		setHoverBarOpen(false);
		setSessionMenuOpen(false);
		const active = document.activeElement;
		if (active instanceof HTMLElement && body.current?.contains(active))
			active.blur();
		setMode("minimized");
	}, [body, clearHoverTimers]);
	useEffect(() => {
		if (!bottom) {
			setMode("compact");
			return;
		}
		if (mode === "compact" || mode === "minimized") return;
		const outside = (event: PointerEvent) => {
			if (!(event.target instanceof Element)) return;
			if (
				event.target.closest(
					"#bottom-agent-host, [role=dialog], [role=menu], [data-radix-popper-content-wrapper]",
				)
			)
				return;
			if (event.target.closest("[data-panel]")) collapse();
		};
		// A click inside a sandboxed reader never bubbles up to this document.
		const onWindowBlur = () => {
			requestAnimationFrame(() => {
				if (document.activeElement?.matches("[data-panel] iframe")) collapse();
			});
		};
		const onEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing || event.defaultPrevented)
				return;
			if (
				event.target !== document.body &&
				!(
					event.target instanceof Element &&
					event.target.closest("#bottom-agent-host")
				)
			)
				return;
			collapse();
		};
		document.addEventListener("pointerdown", outside, true);
		window.addEventListener("blur", onWindowBlur);
		window.addEventListener("keydown", onEscape);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			window.removeEventListener("blur", onWindowBlur);
			window.removeEventListener("keydown", onEscape);
		};
	}, [bottom, mode, collapse]);
	const activate = useCallback(() => {
		clearHoverTimers();
		setHoverBarOpen(false);
		setSessionMenuOpen(false);
		setMode(hasConversation ? "conversation" : "editing");
	}, [clearHoverTimers, hasConversation]);
	return {
		mode,
		collapse,
		minimize,
		activate,
		showHoverBar:
			bottom && mode === "compact" && (hoverBarOpen || sessionMenuOpen),
		sessionMenuOpen,
		onSessionMenuOpenChange,
		onDockPointerEnter,
		onDockPointerLeave,
	};
}

function sessionRowTitle(
	session: AgentSessionRecord,
	fallback: string,
): string {
	const rawTitle = session.title?.trim() ?? "";
	const firstUser =
		session.lines.find((line) => line.kind === "user")?.text ?? "";
	return displayHistoryTitle(rawTitle || firstUser) || fallback;
}

/** Hover-revealed session switcher bar above the compact floating dock row. */
export function BottomChatSessionBar({
	activeTabId,
	agentId,
	menuOpen,
	onMenuOpenChange,
	onNewConversation,
	onOpenSession,
	onMinimize,
}: {
	activeTabId: string;
	agentId: string | null;
	menuOpen: boolean;
	onMenuOpenChange: (open: boolean) => void;
	onNewConversation: () => void;
	onOpenSession: (session: AgentSessionRecord) => void;
	onMinimize: () => void;
}) {
	const { t } = useTranslation("agent");
	const sessions = useAgentSessionStore((s) => s.sessions);
	const recent = useMemo(() => {
		const filtered = agentId
			? sessions.filter((item) => item.agentId === agentId)
			: sessions;
		return [...filtered].sort((a, b) => {
			const ta = Date.parse(a.updatedAt ?? a.startedAt) || 0;
			const tb = Date.parse(b.updatedAt ?? b.startedAt) || 0;
			return tb - ta;
		});
	}, [agentId, sessions]);
	const activeSession =
		activeTabId === "draft"
			? null
			: (sessions.find((item) => item.id === activeTabId) ?? null);
	const activeLabel = activeSession
		? sessionRowTitle(activeSession, t("history.untitled"))
		: t("tabs.new");

	return (
		<div
			data-chat-preview
			className="flex shrink-0 items-center gap-2 border-b border-(--hairline) px-3 py-1.5"
		>
			<DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						className="apple-press apple-press-soft flex min-w-0 flex-1 items-center gap-1 rounded-md px-1.5 py-1 text-left text-sm font-medium text-foreground hover:bg-muted/70 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
					>
						<span className="min-w-0 truncate">{activeLabel}</span>
						<ChevronDown
							className="size-3.5 shrink-0 text-muted-foreground"
							aria-hidden
						/>
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					side="top"
					align="start"
					sideOffset={8}
					collisionPadding={8}
					className="w-72 max-w-[calc(100vw-2rem)] p-1"
				>
					<DropdownMenuItem
						onSelect={() => {
							onMenuOpenChange(false);
							onNewConversation();
						}}
						className="gap-2 py-1.5 text-sm"
					>
						<Plus className="size-3.5 shrink-0 text-muted-foreground" />
						<span>{t("tabs.new")}</span>
					</DropdownMenuItem>
					{recent.length > 0 ? (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuLabel className="py-1 text-caption">
								{t("history.label")}
							</DropdownMenuLabel>
							<div className="agentero-scroll max-h-60 overflow-y-auto">
								{recent.slice(0, 12).map((session) => {
									const isActive = session.id === activeTabId;
									return (
										<DropdownMenuItem
											key={session.id}
											onSelect={() => {
												onMenuOpenChange(false);
												onOpenSession(session);
											}}
											className="justify-between gap-2 py-1.5 text-sm"
										>
											<span className="min-w-0 truncate">
												{sessionRowTitle(session, t("history.untitled"))}
											</span>
											{isActive ? (
												<Check className="size-3.5 shrink-0 text-foreground" />
											) : null}
										</DropdownMenuItem>
									);
								})}
							</div>
						</>
					) : null}
				</DropdownMenuContent>
			</DropdownMenu>
			<div className="flex shrink-0 items-center">
				<ChatAction label={t("dock.collapse")} onClick={onMinimize}>
					<ChevronDown className="size-3.5" />
				</ChatAction>
			</div>
		</div>
	);
}

/** Isolated 1-second clock used only by the floating dock placeholder. */
export function useRunElapsedSeconds(active: boolean): number {
	const [seconds, setSeconds] = useState(0);
	useEffect(() => {
		if (!active) {
			setSeconds(0);
			return;
		}
		const start = Date.now();
		setSeconds(0);
		const timer = window.setInterval(() => {
			setSeconds(Math.floor((Date.now() - start) / 1000));
		}, 1000);
		return () => window.clearInterval(timer);
	}, [active]);
	return seconds;
}

export function formatWorkingElapsed(
	totalSeconds: number,
	t: TFunction<"agent">,
): string {
	const clamped = Math.max(0, Math.floor(totalSeconds));
	if (clamped < 60) {
		return t("dock.durationSeconds", { seconds: clamped });
	}
	const totalMinutes = Math.floor(clamped / 60);
	const seconds = clamped % 60;
	if (totalMinutes < 60) {
		return t("dock.durationMinutesSeconds", {
			minutes: totalMinutes,
			seconds,
		});
	}
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return t("dock.durationHoursMinutes", { hours, minutes });
}

export function ChatAction({
	label,
	pressed,
	onClick,
	children,
}: {
	label: string;
	pressed?: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<QuietIconButton
					aria-label={label}
					aria-pressed={pressed}
					className="aria-pressed:bg-muted aria-pressed:text-foreground"
					onClick={onClick}
				>
					{children}
				</QuietIconButton>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}
