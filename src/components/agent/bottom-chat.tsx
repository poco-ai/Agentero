import { ChevronUp, X } from "lucide-react";
import {
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { AgentThinkingOrb } from "@/components/agent/agent-thinking-orb";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import {
	useActiveChatLines,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import { getActiveLines } from "@/lib/agent/agent-session-store";
import type { AgentPhaseState } from "@/lib/agent/api";
import { cn } from "@/lib/core/utils";

export type BottomMode = "compact" | "editing" | "conversation";

export function useBottomChat(
	bottom: boolean,
	body: RefObject<HTMLDivElement | null>,
) {
	const [mode, setMode] = useState<BottomMode>("compact");
	const [dismissed, setDismissed] = useState<string | null>(null);
	// Subscribe to identity only. The preview reads the streaming text separately.
	const latest = useAgentSessionStore((s) => {
		if (!bottom) return null;
		const line = getActiveLines(s.sessions, s.activeTabId, s.draftLines).at(-1);
		return line && line.kind !== "user" ? `${s.activeTabId}:${line.id}` : null;
	});
	const collapse = useCallback(() => {
		const active = document.activeElement;
		if (active instanceof HTMLElement && body.current?.contains(active))
			active.blur();
		setMode("compact");
	}, [body]);
	useEffect(() => {
		if (!bottom) {
			setMode("compact");
			return;
		}
		if (mode === "compact") return;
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
	return {
		mode,
		collapse,
		edit: () => setMode("editing"),
		expand: () => setMode("conversation"),
		showPreview: latest !== null && latest !== dismissed,
		dismiss: () => setDismissed(latest),
	};
}

export function ChatAction({
	label,
	onClick,
	children,
}: {
	label: string;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<QuietIconButton aria-label={label} onClick={onClick}>
					{children}
				</QuietIconButton>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

export function BottomChatPreview({
	running,
	standalone = false,
	phase,
	onExpand,
	onDismiss,
}: {
	running: boolean;
	standalone?: boolean;
	phase: AgentPhaseState | null;
	onExpand: () => void;
	onDismiss: () => void;
}) {
	const { t } = useTranslation("agent");
	const last = useActiveChatLines().at(-1);
	const parts = last?.kind === "agent" ? last.parts : [];
	let toolTitle = "";
	let text = last?.kind === "error" || last?.kind === "system" ? last.text : "";
	for (let i = parts.length - 1; i >= 0; i--) {
		const part = parts[i];
		if (part.type === "text" && !text) text = part.text.trim();
		if (
			part.type === "tool" &&
			!toolTitle &&
			(!running ||
				part.tool.status === "in_progress" ||
				part.tool.status === "pending")
		)
			toolTitle = part.tool.title;
		if ((running && toolTitle) || (!running && text)) break;
	}
	return (
		<div
			data-chat-preview
			className={cn(
				"flex shrink-0 items-center gap-1",
				standalone ? "px-2 py-1.5" : "mx-3 border-b py-1",
			)}
		>
			<button
				type="button"
				onClick={onExpand}
				aria-label={t("dock.expand")}
				className={cn(
					"flex h-7 min-w-0 flex-1 items-center gap-2 text-left text-xs hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring",
					standalone ? "rounded-lg px-2" : "rounded-md px-1",
				)}
			>
				{running ? (
					<AgentThinkingOrb streaming parts={parts} phase={phase} />
				) : null}
				<span className="min-w-0 flex-1 truncate">
					{running
						? toolTitle
						: (text || toolTitle).trim().slice(0, 240) || t("dock.expand")}
				</span>
				<ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
			</button>
			{!running && (
				<ChatAction label={t("dock.dismiss")} onClick={onDismiss}>
					<X className="size-3.5" />
				</ChatAction>
			)}
		</div>
	);
}
