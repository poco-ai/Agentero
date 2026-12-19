/**
 * Per-window vault hold for popouts that do not run `useAppBootstrap`.
 *
 * The main window holds inside `vault:opened`. Popouts release the lease
 * obtained by this hook when switching vaults or unmounting.
 */

import { useCallback, useEffect, useMemo, useRef } from "react";
import { registerExternalLibraryReconciler } from "@/app/bootstrap/refresh-wave";
import { useCatalogChanges } from "@/hooks/use-catalog-changes";
import { matchesVault } from "@/lib/core/path";
import { startJobCompletionRefresh } from "@/lib/paper/job-refresh";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { holdWindowVault } from "@/lib/vault/window-hold";
import { reconcileExternalLibraryChange } from "@/lib/workspace/papers/reconcile";

function canonicalVaultPath(path: string | null | undefined): string {
	return (path ?? "").trim().replace(/[\\/]+$/, "");
}

/** Trailing-separator-insensitive identity, matching `openLocalVaultPath`. */
export function vaultPathsMatch(
	a: string | null | undefined,
	b: string | null | undefined,
): boolean {
	return matchesVault(a ?? null, b);
}

export type WindowVaultHold = {
	/** Start a vault operation. Invalidates any older ticket. */
	claim(): number;
	current(): number;
	holds(path: string): boolean;
	/** Drop `ticket` only while it is still the current one. */
	invalidate(ticket: number): void;
	/**
	 * Run `task` after older vault operations. A stale ticket is skipped.
	 * Call `adopt` from inside `task`; it does not re-enter this queue.
	 */
	enqueue(ticket: number, task: () => Promise<void>): Promise<void>;
	/**
	 * Release the vault this window holds, then hold `path`. Empty and remote
	 * paths release the previous local vault and do not hold.
	 */
	adopt(path: string, ticket: number): Promise<void>;
};

export function useWindowVaultHold(): WindowVaultHold {
	useCatalogChanges();
	// Wire external library reconciliation so `noteCatalogChange()` flushes
	// don't no-op in popouts that skip `registerLifecycleHandlers()`.
	useEffect(() => {
		registerExternalLibraryReconciler(reconcileExternalLibraryChange);
		return () => {
			registerExternalLibraryReconciler(null);
		};
	}, []);
	// Keep the shared stream alive without claiming executor work or
	// duplicating main-window notifications.
	useEffect(() => startJobCompletionRefresh({ popout: true }), []);
	const heldRef = useRef<Awaited<ReturnType<typeof holdWindowVault>>>(null);
	const epochRef = useRef(0);
	const queueRef = useRef(Promise.resolve());
	const runningRef = useRef(0);

	useEffect(() => {
		return () => {
			epochRef.current += 1;
			const held = heldRef.current;
			heldRef.current = null;
			void held?.release();
		};
	}, []);

	const claim = useCallback(() => {
		epochRef.current += 1;
		return epochRef.current;
	}, []);

	const current = useCallback(() => epochRef.current, []);
	const holds = useCallback(
		(path: string) =>
			isRemoteVaultHandle(path)
				? !heldRef.current
				: matchesVault(heldRef.current?.path ?? null, path),
		[],
	);

	const invalidate = useCallback((ticket: number) => {
		if (epochRef.current === ticket) epochRef.current += 1;
	}, []);

	const adoptBody = useCallback(async (path: string, ticket: number) => {
		if (ticket !== epochRef.current) return;
		const key = canonicalVaultPath(path);
		if (key && vaultPathsMatch(heldRef.current?.path, key)) return;
		const previous = heldRef.current;
		if (previous) {
			heldRef.current = null;
			await previous.release();
		}
		if (ticket !== epochRef.current) return;
		const held = await holdWindowVault(key);
		if (ticket !== epochRef.current) {
			await held?.release();
			return;
		}
		heldRef.current = held;
	}, []);

	const enqueue = useCallback((ticket: number, task: () => Promise<void>) => {
		const run = queueRef.current.then(async () => {
			if (ticket !== epochRef.current) return;
			runningRef.current += 1;
			try {
				await task();
			} finally {
				runningRef.current -= 1;
			}
		});
		queueRef.current = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}, []);

	const adopt = useCallback(
		(path: string, ticket: number) => {
			if (runningRef.current > 0) return adoptBody(path, ticket);
			return enqueue(ticket, () => adoptBody(path, ticket));
		},
		[adoptBody, enqueue],
	);

	return useMemo(
		() => ({ claim, current, invalidate, enqueue, adopt, holds }),
		[claim, current, invalidate, enqueue, adopt, holds],
	);
}
