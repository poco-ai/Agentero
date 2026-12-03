import type { ReactNode } from "react";

/** Renders inside `PromptInputTools`; the add button needs the PromptInput attachment context. */
export function ComposerToolbar({ addButton }: { addButton: ReactNode }) {
	return <>{addButton}</>;
}
