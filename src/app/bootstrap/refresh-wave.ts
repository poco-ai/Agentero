import { bindRefreshPort } from "@/lib/lifecycle/refresh-port";
/**
 * One refresh for a burst of imports, renames, and the files this app just
 * wrote. The disk work is a catalog list (or one `ensure_row` per paper) and
 * a wiki update of the touched paths. A full library rescan stays on the
 * external callers that cannot name a paper folder.
 *
 * An open import or metadata-recognition job holds the wave open, so a batch
 * whose papers land slower than the old debounce still refreshes once.
 */

import type { CatalogChangeKind } from "@/generated/bindings";
import { matchesVault } from "@/lib/core/path";
import { activeJobs, subscribeJobs } from "@/lib/jobs/job-store";
import {
	invalidateCatalogRefresh,
	refreshCatalog,
} from "@/lib/paper/catalog-refresh";
import { loadCustomProperties } from "@/lib/paper/custom-properties-store";
import {
	libraryStore,
	refreshLibrary,
	setLibraryPapers,
} from "@/lib/paper/library-store";
import type { PaperLibraryRow } from "@/lib/paper/types";
import { perfWait } from "@/lib/platform/perf";
import { isTauri } from "@/lib/platform/tauri";
import { normalizePathKey } from "@/lib/vault/path";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { watchRefreshDelayMs } from "@/lib/vault/shell-activity";
import {
	currentVaultSession,
	getVaultPath,
	refreshKnownDirectories,
	removeTreePaths,
	scheduleTreeRefresh,
} from "@/lib/vault/store";
import { applyWikiPaths } from "@/lib/wiki/api";
import { notifyWikiEmbedTargets } from "@/lib/wiki/embed-refresh";

const WAVE_KINDS = new Set(["import", "recognizeMetadata"]);

type Bucket = {
	properties: boolean;
	completed?: Array<() => void>;
	list: boolean;
	committed: Set<string>;
	ensurePaths: Set<string>;
	wikiPaths: Set<string>;
	treePaths: Set<string>;
	treeRemove: Set<string>;
};

function emptyBucket(): Bucket {
	return {
		properties: false,
		list: false,
		committed: new Set(),
		ensurePaths: new Set(),
		wikiPaths: new Set(),
		treePaths: new Set(),
		treeRemove: new Set(),
	};
}

type RefreshQueue = {
	pending: Bucket;
	running: Bucket | null;
	timer: ReturnType<typeof setTimeout> | null;
};

function emptyQueue(): RefreshQueue {
	return { pending: emptyBucket(), running: null, timer: null };
}

function hasWork(bucket: Bucket): boolean {
	return (
		bucket.properties ||
		bucket.list ||
		bucket.wikiPaths.size > 0 ||
		bucket.treePaths.size > 0 ||
		bucket.treeRemove.size > 0
	);
}

const wave = emptyQueue();
const external = emptyQueue();
let boundSession: AbortSignal | undefined;
let releaseHold: (() => void) | undefined;
let bumpWikiRevision: (() => void) | null = null;

function norm(path: string): string {
	return normalizePathKey(path).replace(/\/+$/, "");
}

export function registerWikiRevisionBump(bump: () => void): void {
	bumpWikiRevision = bump;
}

/**
 * Workspace sync that runs after an external Library refresh. Wired by the
 * lifecycle registration so this coordinator keeps no dependency on the
 * tab/workspace modules it would otherwise close a cycle with.
 */
export type ExternalLibraryReconciler = (
	vaultPath: string,
	previous: readonly PaperLibraryRow[],
	next: readonly PaperLibraryRow[],
	isCurrent: () => boolean,
) => Promise<void>;

let externalLibraryReconciler: ExternalLibraryReconciler | null = null;

export function registerExternalLibraryReconciler(
	reconciler: ExternalLibraryReconciler | null,
): void {
	externalLibraryReconciler = reconciler;
}

// Keep watcher echoes attached to the batch that wrote the path, even
// when the next batch starts before the previous list has returned.
function* committedPrefixes() {
	yield* wave.pending.committed;
	if (wave.running) yield* wave.running.committed;
}

export function isCommittedRefreshPath(path: string): boolean {
	const key = norm(path);
	if (!key) return false;
	for (const prefix of committedPrefixes()) {
		if (key === prefix || key.startsWith(`${prefix}/`)) return true;
	}
	return false;
}

function rememberCommitted(path: string): void {
	const key = norm(path);
	if (key) wave.pending.committed.add(key);
}

function forgetCommitted(path: string): void {
	const key = norm(path);
	if (!key) return;
	for (const prefix of committedPrefixes()) {
		if (prefix === key || prefix.startsWith(`${key}/`)) {
			wave.pending.committed.delete(prefix);
			wave.running?.committed.delete(prefix);
		}
	}
}

function waveActive(): boolean {
	const vault = getVaultPath();
	return activeJobs().some(
		(job) =>
			WAVE_KINDS.has(job.kind) &&
			matchesVault(vault, job.vaultId, job.vaultPath),
	);
}

// Only observe a blocked queue. Progress elsewhere must not restart a debounce.
function held(): boolean {
	if (!waveActive()) return false;
	releaseHold ??= subscribeJobs((job) => {
		if (!WAVE_KINDS.has(job.kind) || waveActive()) return;
		releaseHold?.();
		releaseHold = undefined;
		for (const queue of [wave, external]) {
			if (hasWork(queue.pending)) schedule(queue);
		}
	});
	return true;
}

function schedule(queue: RefreshQueue): void {
	const session = currentVaultSession();
	if (boundSession !== session.signal) {
		boundSession = session.signal;
		session.onDispose(clearRefreshWave);
	}
	if (queue.timer) clearTimeout(queue.timer);
	queue.timer = null;
	if (held() || queue.running) return;
	const kind = queue === external && !queue.pending.list ? "wiki" : "library";
	const scheduledAt = performance.now();
	queue.timer = setTimeout(() => {
		queue.timer = null;
		perfWait(`watch_wait.${kind}`, performance.now() - scheduledAt);
		void flush(queue);
	}, watchRefreshDelayMs(kind));
}

/** Catalog row is already written. Refresh the list and these paths once. */
export function noteCommittedPaths(paths: string[]): void {
	if (paths.length === 0) {
		noteCommittedLibraryList();
		return;
	}
	wave.pending.list = true;
	for (const path of paths) {
		rememberCommitted(path);
		wave.pending.wikiPaths.add(path);
		wave.pending.treePaths.add(path);
	}
	schedule(wave);
}

/** A committed rename: drop the old prefix and refresh both endpoints. */
export function noteCommittedRename(fromAbs: string, toAbs: string): void {
	forgetCommitted(fromAbs);
	rememberCommitted(toAbs);
	wave.pending.list = true;
	wave.pending.wikiPaths.add(fromAbs);
	wave.pending.wikiPaths.add(toAbs);
	wave.pending.treeRemove.add(fromAbs);
	wave.pending.treePaths.add(toAbs);
	schedule(wave);
}

/**
 * File-tree paths from the watcher. While an import wave is open they wait
 * for that wave, so a batch does not re-list `papers/` once per paper.
 */
export function noteTreePaths(paths: string[]): void {
	const deferred: string[] = [];
	const immediate: string[] = [];
	for (const path of paths) {
		if (!path) continue;
		if (waveActive() || isCommittedRefreshPath(path)) deferred.push(path);
		else immediate.push(path);
	}
	if (deferred.length > 0) {
		for (const path of deferred) wave.pending.treePaths.add(path);
		schedule(wave);
	}
	if (immediate.length > 0) scheduleTreeRefresh(immediate);
}

/** Quiet catalog list, coalesced with an in-flight import wave. */
export function noteCommittedLibraryList(): void {
	wave.pending.list = true;
	schedule(wave);
}

/** The Host committed a catalog change that the filesystem watcher cannot see. */
export function noteCatalogChange(kind: CatalogChangeKind): void {
	if (kind !== "papers") wave.pending.properties = true;
	if (kind !== "properties") wave.pending.list = true;
	schedule(wave);
}

async function refreshWhileHeld(vault: string) {
	const session = currentVaultSession();
	if (wave.pending.properties || wave.running?.properties) {
		wave.pending.properties = false;
		await loadCustomProperties(vault);
		if (!session.isActive()) return;
	}
	await refreshLibrary();
}

/** Join just the pending batch, never all future work. A foreground job
 * must not wait for a held import (which may itself depend on this job). */
export async function flushCommittedLibraryList(vault: string): Promise<void> {
	const activeVault = getVaultPath();
	if (!activeVault || !matchesVault(activeVault, vault)) return;
	if (waveActive()) return refreshWhileHeld(activeVault);
	noteCommittedLibraryList();
	const batch = wave.pending;
	const done = new Promise<void>((resolve) => {
		batch.completed ??= [];
		batch.completed.push(resolve);
	});
	if (!wave.running) {
		if (wave.timer) clearTimeout(wave.timer);
		wave.timer = null;
		void flush(wave);
	}
	await done;
}

/**
 * Wiki path from the watcher. Files this wave just wrote stay on the wave;
 * everything else debounces on its own.
 */
export function noteWikiPath(path: string): void {
	if (!path) return;
	if (isCommittedRefreshPath(path)) {
		wave.pending.wikiPaths.add(path);
		schedule(wave);
		return;
	}
	external.pending.wikiPaths.add(path);
	schedule(external);
}

/** Watcher paths under papers/ that this app did not just commit. */
export function noteExternalLibraryPaths(paths: string[]): void {
	const outside: string[] = [];
	let held = false;
	for (const path of paths) {
		if (isCommittedRefreshPath(path)) {
			wave.pending.wikiPaths.add(path);
			held = true;
		} else {
			outside.push(path);
		}
	}
	if (held) schedule(wave);
	if (outside.length === 0) return;
	external.pending.list = true;
	for (const path of outside) {
		external.pending.ensurePaths.add(path);
		external.pending.wikiPaths.add(path);
	}
	schedule(external);
}

function completeBatch(callbacks?: Array<() => void>) {
	for (const resolve of callbacks ?? []) resolve();
}

export function clearRefreshWave(): void {
	releaseHold?.();
	releaseHold = undefined;
	invalidateCatalogRefresh();
	for (const queue of [wave, external]) {
		if (queue.timer) clearTimeout(queue.timer);
		completeBatch(queue.pending.completed);
		completeBatch(queue.running?.completed);
		Object.assign(queue, emptyQueue());
	}
}

async function flush(queue: RefreshQueue): Promise<void> {
	if (held() || queue.running || !hasWork(queue.pending)) return;
	const vault = getVaultPath();
	const bucket = queue.pending;
	queue.pending = emptyBucket();
	if (!vault || !isTauri()) return completeBatch(bucket.completed);
	queue.running = bucket;
	const active = () =>
		queue.running === bucket && matchesVault(getVaultPath(), vault);
	try {
		// Remote catalogs have a list command, but no local directory,
		// custom-property or wiki index operations.
		if (isRemoteVaultHandle(vault)) {
			if (bucket.list) await refreshCatalog(vault, "list", setLibraryPapers);
			return;
		}
		if (bucket.properties) {
			await loadCustomProperties(vault);
			if (!active()) return;
		}
		if (bucket.treeRemove.size) removeTreePaths([...bucket.treeRemove]);
		if (bucket.treePaths.size)
			await refreshKnownDirectories([...bucket.treePaths]);
		if (!active()) return;
		if (bucket.list) {
			await refreshCatalog(
				vault,
				{
					ensurePaths: [...bucket.ensurePaths],
					async beforePublish(papers, isCurrent) {
						await externalLibraryReconciler?.(
							vault,
							libraryStore.getState().papers,
							papers,
							isCurrent,
						);
					},
				},
				setLibraryPapers,
			);
		}
		if (!active() || !bucket.wikiPaths.size) return;
		const wikiPaths = [...bucket.wikiPaths];
		try {
			await applyWikiPaths(vault, wikiPaths);
			if (active()) bumpWikiRevision?.();
		} catch {
			// Even on index failure, mounted embeds can re-read the changed paths.
		}
		if (active()) notifyWikiEmbedTargets(wikiPaths);
	} finally {
		completeBatch(bucket.completed);
		if (queue.running === bucket) {
			queue.running = null;
			if (queue.pending.completed && waveActive()) {
				// A new import started while the previous list was in flight.
				const complete = queue.pending.completed;
				queue.pending.completed = undefined;
				void refreshWhileHeld(vault).finally(() => completeBatch(complete));
			}
			if (queue.pending.completed) void flush(queue);
			else if (hasWork(queue.pending)) schedule(queue);
		}
	}
}

bindRefreshPort({
	noteCommittedLibraryList,
	flushCommittedLibraryList,
	noteWikiPath,
	clearRefreshWave,
	registerWikiRevisionBump,
});
