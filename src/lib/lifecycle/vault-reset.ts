/**
 * Tier-1 registry for vault-scoped frontend store resets.
 *
 * Stores and bootstrap wiring register reset handlers explicitly during
 * window startup (zero import-time side effects). Every vault transition —
 * main-window `vault:opened` disposal, `commitVault`, and popout vault
 * attach/retarget (`FeatureWindowRoot` / `DocWindowRoot` / `attachWindowToVault`)
 * — runs through this single pipeline so newly added stores cannot drift across
 * four manual checklists.
 */

import { errorText } from "@/lib/core/error";
import { logger } from "@/lib/platform/logger";

export type VaultResetScope = "all" | "main" | "popout";

export type VaultResetContext = {
	/** Window role executing the reset. */
	scope: Exclude<VaultResetScope, "all">;
	/** Outgoing vault path when known (e.g. `vault:opened` disposal). */
	vaultId?: string | null;
	/** Preserve the Agent workspace shell when rebasing across a vault switch. */
	keepAgentWindow?: boolean;
};

export type VaultResetHandler = (ctx: VaultResetContext) => void;

export type VaultResetEntry = {
	readonly id: string;
	readonly scope: VaultResetScope;
	readonly reset: VaultResetHandler;
};

type RegisteredEntry = VaultResetEntry & { readonly token: symbol };

export class VaultResetRegistry {
	private readonly entries: RegisteredEntry[] = [];

	/**
	 * Register (or replace by `id`) a vault-scoped reset handler.
	 * Returns an idempotent disposer that only removes this exact registration.
	 */
	register(entry: VaultResetEntry): () => void {
		const token = Symbol(entry.id);
		const record: RegisteredEntry = {
			id: entry.id,
			scope: entry.scope,
			reset: entry.reset,
			token,
		};
		const existingIndex = this.entries.findIndex(
			(item) => item.id === entry.id,
		);
		if (existingIndex >= 0) {
			this.entries[existingIndex] = record;
		} else {
			this.entries.push(record);
		}
		return () => {
			const idx = this.entries.findIndex((item) => item.token === token);
			if (idx >= 0) this.entries.splice(idx, 1);
		};
	}

	/** Run all handlers matching `ctx.scope` in registration order. */
	run(ctx: VaultResetContext): void {
		const snapshot = [...this.entries];
		for (const entry of snapshot) {
			if (entry.scope !== "all" && entry.scope !== ctx.scope) continue;
			try {
				entry.reset(ctx);
			} catch (error) {
				logger.warn("vault reset handler failed", {
					id: entry.id,
					scope: ctx.scope,
					error: errorText(error),
				});
			}
		}
	}

	/** Current registered entries (for diagnostics and tests). */
	list(): readonly VaultResetEntry[] {
		return this.entries.map(({ id, scope, reset }) => ({ id, scope, reset }));
	}

	/** Clear all registrations (intended for isolated tests). */
	clear(): void {
		this.entries.length = 0;
	}
}

export const vaultResetRegistry = new VaultResetRegistry();

export function registerVaultReset(entry: VaultResetEntry): () => void {
	return vaultResetRegistry.register(entry);
}

export function runVaultReset(ctx: VaultResetContext): void {
	vaultResetRegistry.run(ctx);
}

export function listVaultResets(): readonly VaultResetEntry[] {
	return vaultResetRegistry.list();
}
