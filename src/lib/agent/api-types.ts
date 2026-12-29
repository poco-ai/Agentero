/** Shared Agent catalog and prompt types without the runtime API. */

import type { FormulaPassage } from "@/lib/agent/formula-passage";
import type { PdfVisualNormalizedRect } from "@/lib/pdf-visual/types";

export type PromptImage = {
	data: string;
	mimeType: string;
	/** Composer-assigned id linking `{{img:id}}` tokens to sent/queued images. */
	id?: string;
	/** Original filename shown on inline image chips and previews. */
	filename?: string;
};

export type BrowserVisualDraft = {
	kind: "browser";
	id: string;
	comment: string;
	image: PromptImage;
	source: {
		url: string;
		title: string;
		capturedAt: string;
		mode: "element" | "text" | "region";
		text: string;
		selector?: string;
		rect: { x: number; y: number; width: number; height: number };
		viewport: { width: number; height: number };
	};
};

export type ChatVisualAnnotation =
	| {
			kind?: "pdf";
			id: string;
			page: number;
			comment: string;
			image: PromptImage;
			paperPath?: string;
			visualKind?: "formula";
			passage?: FormulaPassage;
			/**
			 * Anchor of a formula crop, so that a resend names its paper to the Host
			 * and leaves its ask pin again. Missing on older messages.
			 */
			quote?: string;
			paperAbsPath?: string;
			sourcePdfKey?: string;
			rects?: PdfVisualNormalizedRect[];
	  }
	| BrowserVisualDraft;

export type CatalogAcpStatus = "missing" | "not-probed" | "ready" | "failed";

export type CatalogEntry = {
	templateId: string;
	name: string;
	description: string;
	command: string;
	args: string[];
	installHint: string;
	/** Shell command for guided install (e.g. Claude ACP adapter via npm). */
	installCommand?: string | null;
	/** Host CLI OAuth/login command opened by Agentero's terminal helper. */
	loginCommand?: string | null;
	/** Interactive host CLI for the "open in terminal" action, when shipped. */
	cliCommand?: string | null;
	/** Host CLI present but ACP entrypoint missing — offer ACP install. */
	offerInstall?: boolean;
	/** Local silent install via `runToolLifecycle` is supported. */
	canInstall?: boolean;
	/** Host detect binary differs from ACP entrypoint (Claude/Codex adapters). */
	adapterDistinct?: boolean;
	/** Agent host CLI on PATH (`detect_command`). */
	binaryAvailable: boolean;
	resolvedPath?: string | null;
	/** ACP entrypoint on PATH (`command`), or served by the bundled tier. */
	acpCommandAvailable: boolean;
	/** Bundled ACP adapter tier present in app resources (offline fallback). */
	acpBundled?: boolean;
	/** Version of the bundled adapter, when staged. */
	acpBundledVersion?: string | null;
	acpStatus: CatalogAcpStatus;
	registeredId?: string | null;
	isDefault: boolean;
	acpAgentName?: string | null;
	lastProbeError?: string | null;
	lastProbedAt?: string | null;
	/** Normalized local host CLI version, when known. */
	installedVersion?: string | null;
	/** Silent-update target (npm latest), when known. */
	latestVersion?: string | null;
	/** Settings shows Upgrade only when this is explicitly true. */
	updateAvailable?: boolean | null;
};

export type AcpSessionCapabilities = {
	list: boolean;
	resume: boolean;
	load: boolean;
	delete: boolean;
	fork?: boolean;
};

export type ProbeResult = {
	agentId: string;
	available: boolean;
	steeringSupported?: boolean;
	agentName?: string | null;
	protocolVersion?: string | null;
	error?: string | null;
	sessionCapabilities?: AcpSessionCapabilities | null;
};
