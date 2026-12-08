export type SaveTarget = {
	writerId: string;
	path: string;
	onPersist: (
		path: string,
		content: string,
		lastSaved: string,
		writerId: string,
	) => Promise<boolean>;
	onDirtyChange: (dirty: boolean) => void;
	onReload?: (content: string) => void;
};

export type SaveState = "saved" | "pending" | "saving" | "error";

const AUTOSAVE_DELAY_MS = 800;

/** One writer per mounted buffer. Keep the immutable snapshot until its
 * write succeeds, materializing the string only on flush. */
export function createAutosave<T extends object>(
	seed: string,
	target: () => SaveTarget,
	serialize: (snapshot: T) => string,
	onSaved: (path: string) => void,
	onState?: (state: SaveState) => void,
) {
	let saved = seed;
	let pending: T | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let writing: Promise<boolean> | null = null;
	let generation = 0;

	async function drain(start: number): Promise<boolean> {
		while (pending) {
			clearTimeout(timer);
			const snapshot = pending;
			const content = serialize(snapshot);
			onState?.("saving");
			const { path, writerId, onPersist } = target();
			let ok: boolean;
			try {
				ok = await onPersist(path, content, saved, writerId);
			} catch {
				// Persistence owns the error prompt.
				ok = false;
			}
			if (start !== generation) return false;
			if (!ok) {
				// A later flush may have joined this write. Try its newer edit
				// against the unchanged disk seed, never loop on a failed snapshot.
				if (pending === snapshot) {
					onState?.("error");
					return false;
				}
				continue;
			}
			saved = content;
			if (pending === snapshot) pending = null;
			// A successful disk write also reseeds the tab, clearing its dirty
			// flag. Restore it if another edit arrived during that write.
			target().onDirtyChange(pending !== null);
			onSaved(path);
			if (!pending) onState?.("saved");
		}
		return true;
	}

	function flush(): Promise<boolean> {
		clearTimeout(timer);
		if (writing) return writing;
		if (!pending) return Promise.resolve(true);
		const start = generation;
		writing = drain(start).finally(() => {
			if (generation === start) writing = null;
		});
		return writing;
	}

	function reload(seed: string) {
		generation++;
		clearTimeout(timer);
		pending = null;
		writing = null;
		saved = seed;
		target().onDirtyChange(false);
		onState?.("saved");
	}
	function restore(content: string) {
		const { onReload } = target();
		if (!onReload) return;
		// Invalidate the timer and in-flight settlement before React can
		// unmount this editor or present the replacement seed.
		reload(content);
		onReload(content);
	}
	return {
		flush,
		isDirty: () => pending !== null,
		draft: () => pending && serialize(pending),
		isSaved: (content: string) => saved === content,
		restore,
		discard: () => restore(saved),
		edit(doc: T) {
			const clean = !pending;
			pending = doc;
			if (clean) target().onDirtyChange(true);
			onState?.("pending");
			clearTimeout(timer);
			timer = setTimeout(() => void flush(), AUTOSAVE_DELAY_MS);
		},
		adoptSeed(seed: string) {
			// A sibling's save must never advance the baseline of a live draft.
			if (!pending) saved = seed;
		},
		reload,
	};
}
