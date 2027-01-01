import { createStore } from "zustand/vanilla";
import {
	commands,
	type PaperResources_Serialize,
	type PaperTranslation,
} from "@/generated/bindings";
import {
	matchesVault,
	normalizeRelPaperPath,
	toVaultRelative,
} from "@/lib/core/path";
import { isTerminalJobState, subscribeJobs } from "@/lib/jobs/job-store";
import { libraryStore } from "@/lib/paper/library-store";
import { callCommand } from "@/lib/platform/ipc";
import { logger } from "@/lib/platform/logger";
import { isTauri } from "@/lib/platform/tauri";
import { isRemoteVaultHandle } from "@/lib/vault/remote/remote-vault";
import { currentVaultSession } from "@/lib/vault/store";

export type ResourceRow = Omit<PaperResources_Serialize, "translation"> & {
	translation: PaperTranslation | "queued" | "running" | "failed";
	translationError?: string;
	reading?: boolean;
};

export type ResourceState =
	| ResourceRow["layout"]["status"]
	| ResourceRow["translation"];

const priority = {
	failed: 0,
	no_pdf: 1,
	warning: 2,
	incomplete: 2,
	running: 3,
	queued: 3,
	partial: 4,
	missing: 5,
	available: 6,
	ready: 6,
} satisfies Record<ResourceState, number>;

export function resourceSummary(row: ResourceRow) {
	const states = {
		layout: row.layout.status,
		translation: row.translation,
		notes: row.reading ? "running" : row.notes ? "ready" : "missing",
	} as const;
	// Resolve ties in dependency order. Older translations are usable even
	// when their sidecars don't record completion for individual pages.
	let lead: keyof typeof states = "layout";
	let missing = 0;
	for (const key of ["layout", "translation", "notes"] as const) {
		if (states[key] === "missing") missing++;
		if (priority[states[key]] < priority[states[lead]]) lead = key;
	}
	const state = states[lead];
	return { states, lead, state, missing, rank: priority[state] };
}

export const paperResources = createStore<{
	rows: ReadonlyMap<string, ResourceRow>;
}>(() => ({ rows: new Map() }));

type Observer = {
	refresh: () => void;
	changed: (absPath: string) => void;
	reading: (vault: string, path: string, active: boolean) => void;
};
let observer: Observer | undefined;

export function refreshPaperResources() {
	observer?.refresh();
}

export function paperResourceChanged(absPath: string) {
	observer?.changed(absPath);
}

export function setPaperReading(vault: string, path: string, active: boolean) {
	observer?.reading(vault, path, active);
}

// One observer per main window. Read batches independently of catalog startup and
// re-read only the affected papers after edits or background job completion.
export function observePaperResources(vault: string | null) {
	if (!vault || !isTauri() || isRemoteVaultHandle(vault)) return;
	const session = currentVaultSession();
	const vaultPath = vault;
	const pending = new Set<string>();
	const translations = new Map<
		string,
		Pick<ResourceRow, "translation" | "translationError">
	>();
	const layouts = new Map<string, "queued" | "running">();
	const reading = new Set<string>();
	let disposed = false;
	let busy = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const current = () => !disposed && session.isActive();
	const update = (path: string, patch: Partial<ResourceRow>) => {
		const rows = paperResources.getState().rows;
		const row = rows.get(path);
		if (row)
			paperResources.setState({
				rows: new Map(rows).set(path, { ...row, ...patch }),
			});
	};
	async function drain() {
		if (busy || !current()) return;
		busy = true;
		try {
			while (pending.size && current()) {
				const paths: string[] = [];
				for (const path of pending) {
					paths.push(path);
					pending.delete(path);
					if (paths.length === 64) break;
				}
				const batch = await callCommand(() =>
					commands.paperResources({ vaultPath, paths }),
				);
				if (!current()) return;
				const rows = new Map(paperResources.getState().rows);
				for (const row of batch) {
					if (!libraryStore.getState().paperMetaByRelPath.has(row.path))
						continue;
					const state = layouts.get(row.path);
					rows.set(row.path, {
						...row,
						...translations.get(row.path),
						reading: reading.has(row.path),
						layout: state ? { status: state } : row.layout,
					});
				}
				paperResources.setState({ rows });
			}
		} catch (error) {
			logger.warn("Failed to read paper resources", { error: String(error) });
		} finally {
			busy = false;
		}
	}
	function request(path: string) {
		pending.add(path);
		if (!timer && !busy)
			timer = setTimeout(() => {
				timer = undefined;
				void drain();
			}, 80);
	}
	function syncCatalog() {
		const papers = libraryStore.getState().paperMetaByRelPath;
		const { rows } = paperResources.getState();
		let retained: Map<string, ResourceRow> | undefined;
		for (const path of rows.keys()) {
			if (papers.has(path)) continue;
			retained ??= new Map(rows);
			retained.delete(path);
		}
		for (const path of papers.keys()) if (!rows.has(path)) request(path);
		if (retained) paperResources.setState({ rows: retained });
	}
	const unsubscribe = libraryStore.subscribe((next, prev) => {
		if (next.paperMetaByRelPath !== prev.paperMetaByRelPath) syncCatalog();
	});
	const jobs = subscribeJobs((job) => {
		if (!job.paperPath || !matchesVault(vault, job.vaultPath) || !current())
			return;
		const path = normalizeRelPaperPath(job.paperPath);
		if (job.kind === "layoutTranslate") {
			if (
				job.state === "failed" ||
				job.state === "queued" ||
				job.state === "running"
			) {
				if (
					translations.get(path)?.translation === job.state &&
					job.state !== "failed"
				)
					return;
				const patch = {
					translation: job.state,
					translationError: job.error ?? undefined,
				};
				translations.set(path, patch);
				update(path, patch);
			} else translations.delete(path);
		} else if (job.kind === "layoutAnalyze") {
			if (job.state === "queued" || job.state === "running") {
				if (layouts.get(path) === job.state) return;
				layouts.set(path, job.state);
				update(path, { layout: { status: job.state } });
			} else layouts.delete(path);
		} else if (job.kind !== "downloadAssets") return;
		if (isTerminalJobState(job.state)) request(path);
	});
	observer = {
		// A CLI failure may only change catalog.sqlite, which the file watcher excludes.
		refresh() {
			for (const path of libraryStore.getState().paperMetaByRelPath.keys())
				request(path);
		},
		changed(absPath) {
			const hit = toVaultRelative(vault, absPath).match(
				/^(.+)\/(?:NOTES\.md|[^/]+\.pdf|source\/layout(?:-index|-translate)?\.json)$/i,
			);
			if (hit && libraryStore.getState().paperMetaByRelPath.has(hit[1]))
				request(hit[1]);
		},
		reading(root, path, active) {
			if (!matchesVault(vault, root)) return;
			if (active) reading.add(path);
			else {
				reading.delete(path);
				request(path);
			}
			update(path, { reading: active });
		},
	};
	syncCatalog();
	return () => {
		disposed = true;
		observer = undefined;
		clearTimeout(timer);
		unsubscribe();
		jobs();
		paperResources.setState({ rows: new Map() });
	};
}
