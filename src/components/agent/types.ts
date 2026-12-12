import type { ReactNode } from "react";
import type { PromptImage } from "@/lib/agent/api";
import type { ChatSessionHistoryItem } from "@/lib/agent/chat-state";
import type { SelectionContext } from "@/lib/agent/selection-store";
import type { VisualDraft } from "@/lib/agent/visual-context-store";
import type { PresentedFile } from "@/lib/core/bindings";
import type { PaperMetadata, PaperTreeLabelMode } from "@/lib/paper";

/** Follow-up prompts waiting until the active run finishes. */
export type QueuedPrompt = {
	id: string;
	text: string;
	workflow?: string;
	/** Vault paths frozen when the user queued the message. */
	contextPaths: string[];
	/** Skill ids frozen when the user queued the message. */
	skillIds: string[];
	/** Selection chips frozen when the user queued the message. */
	selections: SelectionContext[];
	/** Visual source drafts frozen when the user queued the message. */
	visualDrafts: VisualDraft[];
	/** Composer image attachments frozen when the user queued the message. */
	images?: PromptImage[];
	/** Raised evidence cap frozen with this follow-up. Omit for the default. */
	fullChars?: number;
};

export type AgentPanelProps = {
	vaultPath: string | null;
	selectedPath?: string | null;
	/**
	 * Catalog title for the focused paper (chip label prefers this over folder name).
	 */
	selectedPaperTitle?: string | null;
	vaultMarkdownPaths?: string[];
	/**
	 * Vault-relative directory paths from the file tree.
	 * Used so context chips show a folder icon for org / notes dirs.
	 */
	vaultDirectoryPaths?: string[];
	/**
	 * Vault-relative **paper** folder paths (marker-based under `papers/`).
	 * Chips use the same ScrollText paper icon as the file tree.
	 */
	vaultPaperPaths?: string[];
	/**
	 * Catalog rows by vault-relative paper path — same source as the file tree.
	 * Used so `@` / chips show paper titles per `paperTreeLabelMode`.
	 */
	paperMetaByRelPath?: ReadonlyMap<string, PaperMetadata> | null;
	/** Settings → General: paper labels in file tree (display-only). */
	paperTreeLabelMode?: PaperTreeLabelMode;
	/** Start with this harness instead of the registry default (Zen slots). */
	initialAgentId?: string | null;
	/** Report the active harness to the host surface (Zen slot rows). */
	onAgentChange?: (agent: {
		id: string;
		name: string;
		template: string | null;
	}) => void;
	/** One-shot ACP history row to load (Zen harness history). */
	openHistoryItem?: ChatSessionHistoryItem | null;
	/** Clear the one-shot request once loading has started. */
	onOpenHistoryHandled?: () => void;
	onOpenHistoryError?: (item: ChatSessionHistoryItem, error: unknown) => void;
	/**
	 * A history row is queued for this panel but hydration has not started yet.
	 * Shows the restore shimmer instead of the empty-chat suggestions.
	 */
	restoringHistory?: boolean;
	/**
	 * The host surface already lists this harness's ACP sessions (Zen rail), so
	 * the panel must not import them into its own store: that listed every
	 * session as an open tab and spawned one ACP process per slot.
	 */
	suppressHistoryImport?: boolean;
	/** Full-page surface: inset the transcript and use the default composer height. */
	wide?: boolean;
	/**
	 * Workspace tab surface (Agent window): the dock owns the tab and the left
	 * rail owns harness/history, so hide the pane header and move the model /
	 * mode controls into the composer footer.
	 */
	workspace?: boolean;
	className?: string;
	headerActions?: ReactNode;
	autoFocus?: boolean;
	title?: string;
	/** Open Settings → Agent (ACP backend registry). */
	onOpenAgentSettings?: () => void;
	/**
	 * Open a chat source path (vault-relative paper/file, or http URL).
	 * Paper paths should open the paper workspace (PDF + NOTES).
	 */
	onOpenSource?: (source: string) => void;
	onOpenArtifact?: (file: PresentedFile) => void;
};

export type UseAgentPanelArgs = Pick<
	AgentPanelProps,
	| "vaultPath"
	| "selectedPath"
	| "selectedPaperTitle"
	| "vaultMarkdownPaths"
	| "vaultDirectoryPaths"
	| "vaultPaperPaths"
	| "paperMetaByRelPath"
	| "paperTreeLabelMode"
>;
