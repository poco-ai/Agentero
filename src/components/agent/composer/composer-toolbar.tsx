import type { ReactNode } from "react";
import {
	Context,
	ContextContent,
	ContextContentHeader,
	ContextTrigger,
} from "@/components/agent/elements/context";

/** Renders inside `PromptInputTools`; the add button needs the PromptInput attachment context. */
export function ComposerToolbar({
	addButton,
	compact = false,
	activeUsage,
}: {
	addButton: ReactNode;
	compact?: boolean;
	activeUsage: { used: number; size: number } | null;
}) {
	return (
		<>
			{!compact && activeUsage && activeUsage.size > 0 ? (
				<Context usedTokens={activeUsage.used} maxTokens={activeUsage.size}>
					<ContextTrigger className="h-7 gap-1 px-1.5 text-xs" />
					<ContextContent>
						<ContextContentHeader />
					</ContextContent>
				</Context>
			) : null}
			{addButton}
		</>
	);
}
