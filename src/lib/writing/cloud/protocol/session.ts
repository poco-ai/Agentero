import { HocuspocusProvider } from "@hocuspocus/provider";
import type { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import {
	type DurableAck,
	durableAck,
	type WritingSessionTicket,
	writingCheckpoint,
} from "./contracts.js";

export class WritingSessionChanged extends Error {
	constructor() {
		super("Writing session changed");
	}
}

export type WritingSessionOptions = {
	projectId: string;
	ticket: WritingSessionTicket;
	accessTicket: () => Promise<WritingSessionTicket>;
	document?: Y.Doc;
	awareness?: Awareness;
	onClose?: (code: number) => void;
	onDurableAck?: (ack: DurableAck) => void;
	onStatus?: (status: "connecting" | "connected" | "disconnected") => void;
	onAuthenticationFailed?: (reason: string) => void;
};

export function connectWritingSession(options: WritingSessionOptions) {
	const { ticket } = options;
	let retried = false;
	let closed = false;
	let expiresAt = ticket.expiresAt;
	async function currentTicket() {
		const next = await options.accessTicket();
		if (
			next.websocketUrl !== ticket.websocketUrl ||
			next.serverUrl !== ticket.serverUrl
		)
			throw new Error("Writing service address changed");
		return next;
	}

	const ownsDoc = !options.document;
	const document = options.document ?? new Y.Doc();
	const provider = new HocuspocusProvider({
		name: options.projectId,
		url: ticket.websocketUrl,
		document,
		awareness: options.awareness,
		onClose: ({ event }) => {
			closed = true;
			options.onClose?.(event.code);
		},
		onOpen: () => {
			closed = false;
		},
		onAuthenticated: () => {
			retried = false;
		},
		token: async () => {
			const next = await currentTicket();
			expiresAt = next.expiresAt;
			return next.token;
		},
		onStatus: ({ status }) => options.onStatus?.(status),
		onAuthenticationFailed: ({ reason }) => {
			// Hocuspocus wraps rejected token callbacks in permissionDeniedHandler.
			// A superseded request must not log out the newly authenticated session.
			if (
				reason ===
				`Failed to get token during sendToken(): ${new WritingSessionChanged()}`
			)
				return;
			// Only retry a token that expired in flight. Never retry an ACL denial.
			if (
				!closed &&
				!retried &&
				expiresAt * 1000 <= Date.now() &&
				reason === "Invalid writing session"
			) {
				retried = true;
				void provider
					.authenticate()
					.catch(() => options.onAuthenticationFailed?.(reason));
				return;
			}
			options.onAuthenticationFailed?.(reason);
		},
		onStateless: ({ payload }) => {
			try {
				const result = durableAck.safeParse(JSON.parse(payload));
				if (result.success && result.data.projectId === options.projectId)
					options.onDurableAck?.(result.data);
			} catch {
				// Other stateless messages are not save confirmations.
			}
		},
	});

	return {
		document,
		provider,
		/** Compare complete state, including pure deletions, against committed history. */
		async checkpoint(signal?: AbortSignal) {
			const state = Y.encodeStateAsUpdate(document);
			const { token } = await currentTicket();
			const response = await fetch(
				`${ticket.serverUrl}/v1/projects/${options.projectId}/checkpoint`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/octet-stream",
					},
					body: new Uint8Array(state),
					signal,
				},
			);
			if (!response.ok)
				throw new Error(`Writing checkpoint unavailable (${response.status})`);
			return writingCheckpoint.parse(await response.json());
		},
		destroy() {
			closed = true;
			provider.destroy();
			if (ownsDoc) document.destroy();
		},
	};
}
