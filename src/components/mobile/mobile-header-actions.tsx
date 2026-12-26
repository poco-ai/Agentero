import {
	BookOpen,
	Bot,
	Check,
	ChevronDown,
	FileText,
	History,
	SquarePen,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { MobileReaderMode } from "@/components/mobile/types";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useOverlayRegistration } from "@/hooks/use-overlay-registration";
import type { AgentDescriptor } from "@/lib/agent/api";
import { cn } from "@/lib/core/utils";

export function MobileReaderModeToggle({
	mode,
	wide,
	onChange,
}: {
	mode: MobileReaderMode;
	wide: boolean;
	onChange: (mode: MobileReaderMode) => void;
}) {
	const { t } = useTranslation("mobile");
	if (wide)
		return (
			<Button
				size="lg"
				className="min-h-11"
				variant="secondary"
				aria-pressed={mode === "notes"}
				onClick={() => onChange(mode === "notes" ? "pdf" : "notes")}
			>
				<FileText />
				{t(mode === "notes" ? "reader.hideNotes" : "reader.showNotes")}
			</Button>
		);
	return (
		<div className="flex shrink-0 rounded-2xl bg-muted p-0.5">
			{(["pdf", "notes"] as const).map((id) => {
				const Icon = id === "pdf" ? BookOpen : FileText;
				return (
					<button
						key={id}
						type="button"
						aria-label={t(`reader.${id}`)}
						aria-pressed={mode === id}
						onClick={() => onChange(id)}
						className={cn(
							"grid size-11 place-items-center rounded-[0.875rem]",
							mode === id
								? "bg-background shadow-raised"
								: "text-muted-foreground",
						)}
					>
						<Icon className="size-5" />
					</button>
				);
			})}
		</div>
	);
}

export function MobileAgentToolbar({
	agents,
	loading,
	disabled,
	selectedAgentId,
	onSelectAgent,
	onOpenHistory,
	onNewChat,
}: {
	agents: AgentDescriptor[];
	loading: boolean;
	disabled: boolean;
	selectedAgentId: string | null;
	onSelectAgent: (agentId: string) => void;
	onOpenHistory: () => void;
	onNewChat: () => void;
}) {
	const { t } = useTranslation("mobile");
	const selectedAgent = agents.find((agent) => agent.id === selectedAgentId);
	const [menuOpen, setMenuOpen] = useState(false);
	useOverlayRegistration("mobile-agent-menu", menuOpen, () =>
		setMenuOpen(false),
	);
	return (
		<div className="mobile-agent-tools flex items-center">
			<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
				<DropdownMenuTrigger asChild disabled={loading || agents.length === 0}>
					<Button
						type="button"
						variant="ghost"
						className="h-11 min-w-11 max-w-[min(24vw,12rem)] gap-1 px-1.5"
						aria-label={t("agent.switchBackend")}
						title={selectedAgent?.name}
						aria-description={selectedAgent?.name}
					>
						<Bot className="hidden size-5" aria-hidden />
						<span className="truncate">
							{selectedAgent?.name ?? t("agent.defaultBackend")}
						</span>
						<ChevronDown className="size-4 text-muted-foreground" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-56">
					{agents.map((agent) => (
						<DropdownMenuItem
							key={agent.id}
							className="min-h-11 gap-2"
							disabled={!agent.available}
							onSelect={() => onSelectAgent(agent.id)}
						>
							<span className="min-w-0 flex-1 truncate">{agent.name}</span>
							{agent.id === selectedAgentId && <Check className="size-4" />}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			<Button
				type="button"
				variant="ghost"
				size="icon"
				className="size-11"
				disabled={disabled}
				aria-label={t("agent.history")}
				onClick={onOpenHistory}
			>
				<History className="size-5" />
			</Button>
			<Button
				type="button"
				variant="ghost"
				size="icon"
				className="size-11"
				disabled={disabled}
				aria-label={t("agentExtra.newChat")}
				onClick={onNewChat}
			>
				<SquarePen className="size-5" />
			</Button>
		</div>
	);
}
