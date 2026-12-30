import { ChevronUp, X } from "lucide-react";
import { marked } from "marked";
import {
	type ReactNode,
	type RefObject,
	useCallback,
	useEffect,
	useMemo,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { QuietIconButton } from "@/components/shared/quiet-icon-button";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { TraceIcon, TraceLine, TraceTitle } from "@/components/ui/trace";
import {
	useActiveChatLines,
	useAgentSessionStore,
} from "@/hooks/use-agent-scope";
import { getActiveLines } from "@/lib/agent/agent-session-store";
import type { AgentPhaseState } from "@/lib/agent/api";
import { streamingLabel } from "@/lib/agent/chat-state";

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

// Read only the first block. No HTML or interactive Markdown inside the button.
function replyPreview(markdown: string) {
	const [block] = marked.lexer(markdown);
	if (!block) return "";
	if (block.type === "table")
		return block.header.map((cell: { text: string }) => cell.text).join(" · ");
	const text: string[] = [];
	marked.walkTokens([block], (token) => {
		if (token.type === "list_item" || token.type === "br") text.push(" ");
		if (
			(token.type === "text" && !token.tokens?.length) ||
			token.type === "code" ||
			token.type === "codespan" ||
			token.type === "escape"
		)
			text.push(token.text);
	});
	return text.join("").trim().replace(/\s+/g, " ");
}

export function BottomChatPreview({
	running,
	phase,
	onExpand,
	onDismiss,
}: {
	running: boolean;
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
	const excerpt = !running && last?.kind === "agent" ? text.slice(0, 512) : "";
	const preview = useMemo(() => replyPreview(excerpt), [excerpt]);
	return (
		<div
			data-chat-preview
			className="mx-3 flex shrink-0 items-center gap-1 border-b py-1"
		>
			<Button
				variant="ghost"
				size="sm"
				type="button"
				onClick={onExpand}
				aria-label={t("dock.expand")}
				className="h-7 min-w-0 flex-1 gap-2 px-1 text-left text-xs font-normal"
			>
				{running ? (
					<TraceLine status="running" className="min-w-0 flex-1 text-xs">
						<TraceIcon>
							<Spinner className="motion-reduce:animate-none" />
						</TraceIcon>
						<TraceTitle>{toolTitle || streamingLabel(phase, [], t)}</TraceTitle>
					</TraceLine>
				) : (
					<span className="min-w-0 flex-1 truncate">
						{(preview || text || toolTitle).trim().slice(0, 240) ||
							t("dock.expand")}
					</span>
				)}
				<ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />
			</Button>
			{!running && (
				<ChatAction label={t("dock.dismiss")} onClick={onDismiss}>
					<X className="size-3.5" />
				</ChatAction>
			)}
		</div>
	);
}
