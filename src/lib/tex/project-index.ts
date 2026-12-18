import { EditorState } from "@codemirror/state";
import { latexLanguage } from "codemirror-lang-latex";
import { events } from "@/generated/bindings";
import { type BibEntry, parseBibEntries } from "@/lib/bibtex/parse";
import {
	dirnameOf,
	joinPath,
	matchesVault,
	normalizePath,
} from "@/lib/core/path";
import { listenWindowEventSafe } from "@/lib/platform/tauri-events";
import { texBuildOptions, texSettingsStore } from "@/lib/tex/config";
import { inspectLatexProject, type LatexProjectInfo } from "@/lib/tex/host";
import {
	resolveTexInputPath,
	type TexOutlineItem,
	texOutlineFromTree,
} from "@/lib/tex/outline";
import { parseTexBibitems } from "@/lib/tex/source";
import { readVaultFile } from "@/lib/vault/fs";
import { vaultStore } from "@/lib/vault/store";
import { resolveTexRoot } from "@/lib/workspace/tex-compile";

export type TexLabel = {
	key: string;
	path: string;
	line: number;
	preview: string;
};
export type TexCitation = BibEntry & { path: string; line: number };
export type TexProjectIndex = LatexProjectInfo & {
	documents: Map<string, string>;
	labels: TexLabel[];
	citations: TexCitation[];
	outline: TexOutlineItem[];
};
const buffers = new Map<string, () => string>();
let bufferVersion = 0;
const bufferListeners = new Set<() => void>();

/**
 * Keystrokes call `invalidateTexProjectIndex` once per doc change, but the
 * subscribers (the problems bar) re-read every open buffer and re-scan it.
 * Publishing once per burst keeps typing off that path; the trailing edge
 * still lands the final state ~160ms after the user stops.
 */
const BUFFER_NOTIFY_DELAY_MS = 160;
let bufferNotifyTimer: ReturnType<typeof setTimeout> | null = null;

function publishTexBuffers(): void {
	bufferVersion += 1;
	for (const listener of bufferListeners) listener();
}

function touchTexBuffers(): void {
	if (bufferNotifyTimer !== null) clearTimeout(bufferNotifyTimer);
	bufferNotifyTimer = setTimeout(() => {
		bufferNotifyTimer = null;
		publishTexBuffers();
	}, BUFFER_NOTIFY_DELAY_MS);
}

/** Re-read mounted TeX buffers after an edit. The snapshot is the version. */
export function subscribeTexBuffers(listener: () => void): () => void {
	bufferListeners.add(listener);
	return () => {
		bufferListeners.delete(listener);
	};
}

export function texBufferVersion(): number {
	return bufferVersion;
}

export function readTexBuffers(): ReadonlyMap<string, string> {
	const documents = new Map<string, string>();
	for (const [path, read] of buffers) {
		try {
			documents.set(path, read());
		} catch {
			// A buffer can unmount between the version bump and this read.
		}
	}
	return documents;
}
const cache = new Map<
	string,
	{ at: number; promise: Promise<TexProjectIndex> }
>();
const subscribers = new Set<(paths: readonly string[]) => void>();
let unlistenFiles: (() => void) | undefined;

/** Save/watcher notifications refresh graph discovery and mounted semantic views. */
export function notifyTexProjectFilesChanged(paths: readonly string[]): void {
	const sources = paths.filter((path) => /\.(?:tex|bib|sty|cls)$/i.test(path));
	if (!sources.length) return;
	invalidateTexProjectIndex();
	for (const subscriber of subscribers) subscriber(sources);
}

export function subscribeTexProjectChanges(
	subscriber: (paths: readonly string[]) => void,
): () => void {
	subscribers.add(subscriber);
	unlistenFiles ??= listenWindowEventSafe(
		events.vaultFileChanged,
		(payload) => {
			const active = vaultStore.getState().vaultPath;
			if (active && !matchesVault(active, payload.vaultPath)) return;
			notifyTexProjectFilesChanged(payload.paths);
		},
	);
	return () => {
		subscribers.delete(subscriber);
		if (!subscribers.size) {
			unlistenFiles?.();
			unlistenFiles = undefined;
		}
	};
}
/**
 * Subscribe the project index cache to TeX root/project setting changes.
 * Returns a disposer for lifecycle teardown (no import-time subscription).
 */
export function startTexProjectIndex(): () => void {
	return texSettingsStore.subscribe((state, previous) => {
		if (state.roots !== previous.roots || state.projects !== previous.projects)
			cache.clear();
	});
}

/** Drop vault-scoped TeX project index caches and pending buffer timers. */
export function clearTexProjectIndexVaultState(): void {
	cache.clear();
	texFileCache.clear();
	bibFileCache.clear();
	if (bufferNotifyTimer !== null) {
		clearTimeout(bufferNotifyTimer);
		bufferNotifyTimer = null;
	}
}

export function registerTexProjectBuffer(
	path: string,
	read: () => string,
): () => void {
	const key = normalizePath(path);
	buffers.set(key, read);
	invalidateTexProjectIndex();
	return () => {
		if (buffers.get(key) === read) buffers.delete(key);
		invalidateTexProjectIndex();
	};
}

export function invalidateTexProjectIndex(): void {
	cache.clear();
	touchTexBuffers();
}

/** Normalize relative segments while retaining Windows/UNC separator style. */
export function texPathKey(path: string): string {
	const normalized = normalizePath(path);
	const prefix = normalized.startsWith("//")
		? "//"
		: normalized.startsWith("/")
			? "/"
			: "";
	const parts: string[] = [];
	for (const part of normalized.slice(prefix.length).split("/")) {
		if (!part || part === ".") continue;
		if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
		else if (part !== ".." || !prefix) parts.push(part);
	}
	return prefix + parts.join("/");
}

function lineNumber(source: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset; i += 1)
		if (source.charCodeAt(i) === 10) line += 1;
	return line;
}

/**
 * Parsing every project file costs ~200ms on a thesis-sized project, and the
 * outline rebuild runs it after each typing pause. A file's parse depends only
 * on its own bytes, so keep the last result per path and re-parse just the
 * buffer that changed.
 */
type ParsedTexFile = {
	source: string;
	items: TexOutlineItem[];
	citations: TexCitation[];
	labels: TexLabel[];
};
type ParsedBibFile = {
	source: string;
	citations: TexCitation[];
};
const texFileCache = new Map<string, ParsedTexFile>();
const bibFileCache = new Map<string, ParsedBibFile>();

function parseTexFile(
	key: string,
	path: string,
	source: string,
): ParsedTexFile {
	const doc = EditorState.create({ doc: source }).doc;
	const items = texOutlineFromTree(
		latexLanguage.parser.parse(source).topNode,
		doc,
	).map((item) => ({ ...item, path, id: `${key}:${item.id}` }));
	const citations = parseTexBibitems(source).map((entry) => ({
		...entry,
		path,
		line: lineNumber(source, entry.from),
	}));
	const labels: TexLabel[] = [];
	for (const item of items) {
		if (item.kind !== "label") continue;
		const from = doc.line(Math.max(1, item.line - 2)).from;
		const to = doc.line(Math.min(doc.lines, item.line + 3)).to;
		labels.push({
			key: item.title,
			path,
			line: item.line,
			preview: source.slice(from, to),
		});
	}
	return { source, items, citations, labels };
}

function parseBibFile(path: string, source: string): ParsedBibFile {
	return {
		source,
		citations: parseBibEntries(source).map((entry) => ({
			...entry,
			path,
			line: lineNumber(source, entry.from),
		})),
	};
}

/** Pure project index builder shared by completion, navigation and outline. */
export function buildTexProjectIndex(
	info: LatexProjectInfo,
	documents: Map<string, string>,
): TexProjectIndex {
	const docs = new Map(
		[...documents].map(([path, content]) => [texPathKey(path), content]),
	);
	const labels: TexLabel[] = [];
	const citations: TexCitation[] = [];
	const outlines = new Map<string, TexOutlineItem[]>();
	const seenTex = new Set<string>();
	const seenBib = new Set<string>();
	for (const path of info.texFiles) {
		const key = texPathKey(path);
		const source = docs.get(key);
		if (source === undefined) continue;
		seenTex.add(key);
		let parsed = texFileCache.get(key);
		if (!parsed || parsed.source !== source) {
			parsed = parseTexFile(key, path, source);
			texFileCache.set(key, parsed);
		}
		outlines.set(key, parsed.items);
		for (const entry of parsed.citations) citations.push(entry);
		for (const entry of parsed.labels) labels.push(entry);
	}
	for (const path of info.bibFiles) {
		const key = texPathKey(path);
		const source = docs.get(key);
		if (source === undefined) continue;
		seenBib.add(key);
		let parsed = bibFileCache.get(key);
		if (!parsed || parsed.source !== source) {
			parsed = parseBibFile(path, source);
			bibFileCache.set(key, parsed);
		}
		for (const entry of parsed.citations) citations.push(entry);
	}
	// A project rename/removal must not keep stale sources alive.
	for (const key of texFileCache.keys())
		if (!seenTex.has(key)) texFileCache.delete(key);
	for (const key of bibFileCache.keys())
		if (!seenBib.has(key)) bibFileCache.delete(key);
	const outline: TexOutlineItem[] = [];
	const visit = (path: string, indent: number, ancestry: Set<string>) => {
		const key = texPathKey(path);
		if (ancestry.has(key)) return;
		const chain = new Set(ancestry).add(key);
		for (const item of outlines.get(key) ?? []) {
			outline.push({ ...item, indent: item.indent + indent });
			if (item.kind !== "file" || !item.fileArg) continue;
			const relative = resolveTexInputPath(path, item.fileArg);
			const rootRelative = joinPath(
				dirnameOf(info.rootPath),
				/\.tex$/i.test(item.fileArg) ? item.fileArg : `${item.fileArg}.tex`,
			);
			const target = outlines.has(texPathKey(rootRelative))
				? rootRelative
				: relative;
			visit(target, item.indent + indent + 1, chain);
		}
	};
	visit(info.rootPath, 0, new Set());
	return { ...info, documents: docs, labels, citations, outline };
}

export function loadTexProjectIndex(path: string): Promise<TexProjectIndex> {
	const key = normalizePath(path);
	const existing = cache.get(key);
	if (existing && Date.now() - existing.at < 1500) return existing.promise;
	const promise = (async () => {
		const rootPath = await resolveTexRoot(path);
		const info = await inspectLatexProject(
			path,
			vaultStore.getState().vaultPath ?? "",
			rootPath,
			texBuildOptions(rootPath),
		);
		const docs = await Promise.all(
			[...new Set([...info.texFiles, ...info.bibFiles])].map(async (file) => {
				const buffer = buffers.get(normalizePath(file));
				try {
					return [file, buffer ? buffer() : await readVaultFile(file)] as const;
				} catch {
					return [file, ""] as const;
				}
			}),
		);
		return buildTexProjectIndex(info, new Map(docs));
	})();
	cache.set(key, { at: Date.now(), promise });
	void promise.catch(() => {
		if (cache.get(key)?.promise === promise) cache.delete(key);
	});
	return promise;
}
