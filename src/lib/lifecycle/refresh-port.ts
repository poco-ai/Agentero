/**
 * Tier-1 refresh-wave port.
 *
 * Domain modules (`lib/paper`, `lib/wiki`) notify the refresh coordinator
 * through this leaf port without importing the Tier-3 bootstrap coordinator in
 * `src/app/bootstrap/refresh-wave.ts`. The coordinator binds itself on module
 * initialization.
 */

export type RefreshPort = {
	noteCommittedLibraryList: (paths?: Iterable<string>) => void;
	flushCommittedLibraryList: (vault: string) => Promise<void>;
	noteWikiPath: (path: string) => void;
	clearRefreshWave: () => void;
	registerWikiRevisionBump: (bump: () => void) => void;
};

let boundPort: RefreshPort | null = null;
let pendingWikiRevisionBump: (() => void) | null = null;

/** Bind the Tier-3 refresh-wave coordinator implementation. */
export function bindRefreshPort(port: RefreshPort): void {
	boundPort = port;
	if (pendingWikiRevisionBump) {
		port.registerWikiRevisionBump(pendingWikiRevisionBump);
	}
}

export function noteCommittedLibraryList(paths?: Iterable<string>): void {
	boundPort?.noteCommittedLibraryList(paths);
}

export async function flushCommittedLibraryList(vault: string): Promise<void> {
	await boundPort?.flushCommittedLibraryList(vault);
}

export function noteWikiPath(path: string): void {
	boundPort?.noteWikiPath(path);
}

export function clearRefreshWave(): void {
	boundPort?.clearRefreshWave();
}

export function registerWikiRevisionBump(bump: () => void): void {
	pendingWikiRevisionBump = bump;
	boundPort?.registerWikiRevisionBump(bump);
}
