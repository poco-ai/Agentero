import { type InvokeArgs, invoke } from "@tauri-apps/api/core";
import { toCommandError } from "@/lib/platform/ipc";
import { isTauri } from "@/lib/platform/tauri";
import { subscribeSafe } from "@/lib/platform/tauri-events";

/**
 * iOS bridge **client** commands (`client_commands.rs`) are mobile-gated and
 * not part of the desktop specta bindings, so this file keeps the string
 * invoke path with the same `Result<T, CommandError>` semantics as
 * {@link callCommand} in `@/lib/platform/ipc`.
 */
async function invokeBridgeApi<T>(
	cmd: string,
	args?: InvokeArgs,
	fallback?: string,
): Promise<T> {
	if (!isTauri()) {
		throw new Error(
			fallback ?? `Command ${cmd} requires the Tauri desktop app.`,
		);
	}
	try {
		return await invoke<T>(cmd, args);
	} catch (err) {
		throw toCommandError(err, fallback ?? `Command ${cmd} failed`);
	}
}

export type BridgeClientStatus = {
	connected: boolean;
	paired: boolean;
	serverId?: string;
	hostName?: string;
	relayEndpoint?: string;
	vaultName?: string;
	vaultId?: string;
	canWrite?: boolean;
	canAgent?: boolean;
	lastError?: string;
};

export type PairPendingEvent = {
	requestId: string;
	verificationCode: string;
};

export async function bridgeConnect(args: {
	offerUrl: string;
	deviceName: string;
}): Promise<BridgeClientStatus> {
	return invokeBridgeApi<BridgeClientStatus>(
		"bridge_connect",
		{ args },
		"Could not connect to this desktop",
	);
}

export async function bridgeDisconnect(forget = false): Promise<void> {
	await invokeBridgeApi<void>(
		"bridge_disconnect",
		{ forget },
		"Could not disconnect from this desktop",
	);
}

export async function bridgeResume(): Promise<BridgeClientStatus> {
	return invokeBridgeApi<BridgeClientStatus>(
		"bridge_resume",
		undefined,
		"Could not resume this desktop connection",
	);
}

export async function bridgeStatus(): Promise<BridgeClientStatus> {
	return invokeBridgeApi<BridgeClientStatus>(
		"bridge_status",
		undefined,
		"Could not read connection status",
	);
}

export async function bridgeRpc<T>(
	method: string,
	params: Record<string, unknown> = {},
): Promise<T> {
	return invokeBridgeApi<T>(
		"bridge_rpc",
		{ method, params },
		`${method} failed`,
	);
}

async function subscribeBridgeEvent<T>(
	eventName: string,
	handler: (payload: T) => void,
): Promise<() => void> {
	if (!isTauri()) return () => undefined;
	const dispose = subscribeSafe(
		(cb) =>
			import("@tauri-apps/api/event").then(({ listen }) =>
				listen<T>(eventName, cb),
			),
		handler,
	);
	await dispose.ready;
	return dispose;
}

export async function listenBridgeStatus(
	handler: (status: BridgeClientStatus) => void,
): Promise<() => void> {
	return subscribeBridgeEvent<BridgeClientStatus>("bridge:status", handler);
}

export type BridgeProgressPhase =
	| "relayConnecting"
	| "e2eeHandshake"
	| "pairing"
	| "authenticating"
	| "connected";

export async function listenBridgeProgress(
	handler: (phase: BridgeProgressPhase) => void,
): Promise<() => void> {
	return subscribeBridgeEvent<BridgeProgressPhase>("bridge:progress", handler);
}

export async function listenPairPending(
	handler: (event: PairPendingEvent) => void,
): Promise<() => void> {
	return subscribeBridgeEvent<PairPendingEvent>("bridge:pair-pending", handler);
}

export async function listenBridgeEvent<T>(
	name: string,
	handler: (payload: T) => void,
): Promise<() => void> {
	return subscribeBridgeEvent<T>(`bridge:event:${name}`, handler);
}
