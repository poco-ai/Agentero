export type MobileReaderMode = "pdf" | "notes";

export type AgentToolItem = {
	toolCallId: string;
	title: string;
	kind?: string | null;
	status: "pending" | "in_progress" | "completed" | "failed" | string;
	content?: string | null;
};

export type AgentLine = {
	id: string;
	role: "assistant" | "user";
	text: string;
	streaming?: boolean;
	tools?: AgentToolItem[];
};

export type AgentToolEvent = {
	sessionId: string;
	toolCallId: string;
	title: string;
	kind?: string | null;
	status: string;
	content?: string | null;
};

export type AgentPlanEntry = {
	content: string;
	status: string;
	priority?: string | null;
};

export type AgentPlanEvent = {
	sessionId: string;
	entries: AgentPlanEntry[];
};

export type AgentPermissionOption = {
	optionId: string;
	name: string;
	kind: string;
};

export type AgentPermissionRequest = {
	requestId: string;
	sessionId: string;
	title: string;
	paths: string[];
	options: AgentPermissionOption[];
	host?: string | null;
};

export type AgentAskUserOption = {
	label: string;
	description?: string | null;
};

export type AgentAskUserQuestion = {
	question: string;
	header?: string | null;
	multiSelect?: boolean;
	options: AgentAskUserOption[];
};

export type AgentAskUserRequest = {
	requestId: string;
	sessionId: string;
	questions: AgentAskUserQuestion[];
};

export type AgentStreamEvent = {
	sessionId: string;
	chunk: string;
};

export type AgentResultEvent = {
	sessionId: string;
	content: string;
};

export type AgentFailedEvent = {
	sessionId: string;
	error?: string;
};

/** Loading phase of a turn bridged from the desktop host. */
export type AgentTurnPhase = "starting" | "waiting-model" | "reconnecting";

export type AgentStatusEvent = {
	sessionId: string;
	phase: AgentTurnPhase;
	/** e.g. "2/5" attempt counter for reconnecting. */
	detail?: string | null;
};

export type AcpSessionInfo = {
	sessionId: string;
	title?: string;
	updatedAt?: string;
};

export type AcpListSessionsResult = {
	sessions: AcpSessionInfo[];
	supported: boolean;
};

export type AcpDeleteSessionResult = {
	sessionId: string;
	deletedOnAgent: boolean;
	agentError?: string | null;
};

export type AcpHistoryLine = {
	id: string;
	kind: string;
	text: string;
};

export type AcpLoadSessionResult = {
	sessionId: string;
	title?: string;
	lines: AcpHistoryLine[];
};

/** Context handoff from the mobile PDF reader or Discover feed into the Agent tab. */
export type MobileAgentHandoff = {
	id: string;
	paperTitle?: string;
	paperPath?: string | null;
	pageNumber?: number;
	quote?: string;
	prompt?: string;
	sessionId?: string | null;
};
