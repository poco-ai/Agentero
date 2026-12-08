import type { Text } from "@codemirror/state";

type SaveTarget = {
	path: string;
	onPersist: (
		path: string,
		content: string,
		lastSaved: string,
	) => Promise<boolean>;
	onDirtyChange: (dirty: boolean) => void;
};

const AUTOSAVE_DELAY_MS = 800;

/** One mounted, non-collaborative CodeMirror buffer. Keep the immutable Text
 * snapshot until its write succeeds, materializing the string only on flush. */
export function createTextAutosave(
	seed: string,
	target: () => SaveTarget,
	onSaved: (path: string) => void,
) {
	let saved = seed;
	let pending: Text | null = null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let writing: Promise<boolean> | null = null;
	let generation = 0;

	async function drain(start: number): Promise<boolean> {
		while (pending) {
			clearTimeout(timer);
			const snapshot = pending;
			const content = snapshot.toString();
			const { path, onPersist } = target();
			let ok: boolean;
			try {
				ok = await onPersist(path, content, saved);
			} catch {
				// Persistence owns the error prompt.
				ok = false;
			}
			if (start !== generation) return false;
			if (!ok) {
				// A later flush may have joined this write. Try its newer edit
				// against the unchanged disk seed, never loop on a failed snapshot.
				if (pending === snapshot) return false;
				continue;
			}
			saved = content;
			if (pending === snapshot) pending = null;
			// A successful disk write also reseeds the tab, clearing its dirty
			// flag. Restore it if another edit arrived during that write.
			target().onDirtyChange(pending !== null);
			onSaved(path);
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

	return {
		flush,
		edit(doc: Text) {
			if (!pending) target().onDirtyChange(true);
			pending = doc;
			clearTimeout(timer);
			timer = setTimeout(() => void flush(), AUTOSAVE_DELAY_MS);
		},
		adoptSeed(seed: string) {
			saved = seed;
		},
		reload(seed: string) {
			generation++;
			clearTimeout(timer);
			pending = null;
			writing = null;
			saved = seed;
			target().onDirtyChange(false);
		},
	};
}
