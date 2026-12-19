import { useCallback, useEffect, useRef, useState } from "react";
import {
	type BridgeClientStatus,
	type BridgeProgressPhase,
	bridgeConnect,
	bridgeDisconnect,
	bridgeResume,
	bridgeStatus,
	listenBridgeProgress,
	listenBridgeStatus,
	listenPairPending,
	type PairPendingEvent,
} from "@/lib/bridge/client";
import { isTauri } from "@/lib/platform/tauri";

const disconnected: BridgeClientStatus = { connected: false, paired: false };

export function useBridgeStatus() {
	const [status, setStatus] = useState(disconnected);
	const [initializing, setInitializing] = useState(isTauri);
	const [pairPending, setPairPending] = useState<PairPendingEvent | null>(null);
	const [phase, setPhase] = useState<BridgeProgressPhase>();
	const [resuming, setResuming] = useState(false);
	const [paused, setPaused] = useState(false);
	const [pairing, setPairing] = useState<{
		offer: string | null;
		canRestore?: boolean;
	} | null>(null);
	const previous = useRef<BridgeClientStatus | null>(null);
	const revision = useRef(0);

	const requestPairing = useCallback((offer: string | null) => {
		if (!previous.current) setPairing({ offer });
	}, []);

	// A command returns a snapshot. The server may already have delivered
	// a newer status (or a verification code) before that promise resolves.
	const receive = useCallback((next: BridgeClientStatus) => {
		revision.current++;
		setStatus(next);
		if (next.connected || next.lastError || !next.serverId) {
			setPhase(undefined);
			setPairPending(null);
			setResuming(false);
		}
		if (next.connected && previous.current) {
			previous.current = null;
			setPairing(null);
			setPaused(false);
		}
	}, []);

	const resume = useCallback(async () => {
		const id = ++revision.current;
		setResuming(true);
		try {
			const next = await bridgeResume();
			if (id === revision.current) receive(next);
			setPaused(false);
		} catch (error) {
			if (id === revision.current) setResuming(false);
			throw error;
		}
	}, [receive]);

	useEffect(() => {
		if (!isTauri()) return;
		let active = true;
		const unlisten: Array<() => void> = [];
		function listen(subscription: Promise<() => void>) {
			return subscription.then((off) => {
				if (active) unlisten.push(off);
				else off();
			});
		}
		async function start() {
			await Promise.allSettled([
				listen(listenBridgeStatus((next) => active && receive(next))),
				listen(listenPairPending((next) => active && setPairPending(next))),
				listen(listenBridgeProgress((next) => active && setPhase(next))),
			]);
			if (!active) return;
			try {
				await resume();
			} catch {
				const next = await bridgeStatus().catch(() => disconnected);
				if (active) receive(next);
			} finally {
				if (active) setInitializing(false);
			}
		}
		void start();
		return () => {
			active = false;
			revision.current++;
			for (const off of unlisten) off();
		};
	}, [receive, resume]);

	useEffect(() => {
		if (!isTauri() || initializing || paused || pairing || resuming) return;
		const onVisible = async () => {
			if (document.visibilityState !== "visible" || previous.current) return;
			const id = revision.current;
			const next = await bridgeStatus().catch(() => null);
			if (!next || id !== revision.current) return;
			receive(next);
			if (next.paired && !next.connected) await resume().catch(() => undefined);
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
	}, [initializing, paused, pairing, resuming, receive, resume]);

	const connect = async (offerUrl: string, deviceName: string) => {
		const id = ++revision.current;
		// A launch URL may arrive before resume. Snapshot the old pairing only
		// when the user actually starts a connection.
		previous.current ??= status;
		const canRestore = previous.current.paired;
		setPairing((current) => current && { ...current, canRestore });
		setPairPending(null);
		setPhase(undefined);
		try {
			const next = await bridgeConnect({ offerUrl, deviceName });
			if (id === revision.current) receive(next);
		} catch (error) {
			if (previous.current === status) previous.current = null;
			throw error;
		}
	};

	const cancelPairing = async () => {
		const saved = previous.current;
		if (saved) {
			await bridgeDisconnect();
			previous.current = null;
			receive({ ...saved, connected: false });
			if (saved.paired && !paused) await resume();
		}
		setPairing(null);
	};

	const disconnect = async (forget: boolean) => {
		await bridgeDisconnect(forget);
		setPaused(!forget);
		setResuming(false);
		receive(
			forget
				? disconnected
				: { ...status, connected: false, lastError: undefined },
		);
	};

	return {
		status,
		initializing,
		paused,
		resuming,
		pairing,
		pairPending,
		phase,
		requestPairing,
		connect,
		cancelPairing,
		resume,
		disconnect,
	};
}
