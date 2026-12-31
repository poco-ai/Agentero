import i18n from "@/i18n";
import {
	dataUrlToPromptImage,
	promptImageToFile,
	readBlobAsDataUrl,
} from "@/lib/agent/prompt-image";
import { dirnameOf, matchesVault, vaultPathKey } from "@/lib/core/path";
import {
	readJsonStorage,
	removeStorageKey,
	writeJsonStorage,
} from "@/lib/platform/storage";
import { STORAGE_KEYS } from "@/lib/platform/storage-registry";
import {
	commitVaultText,
	createVaultDirectory,
	createVaultFile,
	readVaultBytes,
	readVaultFile,
	vaultPathExists,
	writeVaultBytes,
} from "@/lib/vault/fs";
import { joinVaultPath, vaultRelativePath } from "@/lib/vault/path";
import { getVaultPath } from "@/lib/vault/store";
import { historyProjectKey, safeProjectRel } from "@/lib/writing/history";
import {
	draftSchema,
	type FigureDraft,
	type FigureVersion,
	formats,
	type Ledger,
	ledgerSchema,
} from "./ledger";

/** Keep unsubmitted notes in the current window only. A new branch must
 * never inherit the previous image's coordinates, prompt or model. */
export function figureDraft(root: string) {
	const prefix = `${STORAGE_KEYS.figureDraftPrefix}${vaultPathKey(root)}::`;
	// Keep switches between versions lossless even when the storage quota is full.
	const pending = new Map<string, FigureDraft>();
	let storage: Storage | null = null;
	try {
		storage = window.sessionStorage;
	} catch {
		// Editing still works if this WebView does not allow session storage.
	}
	return {
		read(id: string) {
			if (pending.has(id)) return pending.get(id);
			const draft = draftSchema.safeParse(
				readJsonStorage(prefix + id, null, storage),
			);
			return draft.success ? draft.data : undefined;
		},
		save(id: string, draft?: FigureDraft) {
			pending.delete(id);
			if (!draft || (!draft.regions.length && !draft.request.trim())) {
				removeStorageKey(prefix + id, storage);
			} else if (!writeJsonStorage(prefix + id, draft, storage)) {
				removeStorageKey(prefix + id, storage);
				pending.set(id, draft);
			}
		},
	};
}

const conflict = () => new Error(i18n.t("latexBuild:figure.conflict"));

export async function openFigureHistory(vault: string, root: string) {
	const project = vaultRelativePath(vault, root);
	if (!project || safeProjectRel(project) !== project) throw conflict();
	const dir = joinVaultPath(
		vault,
		`.agentero/writing-figures/${historyProjectKey(project)}`,
	);
	const path = joinVaultPath(dir, "ledger.json");
	let baseline = (await vaultPathExists(path))
		? await readVaultFile(path)
		: null;
	const initial: Ledger =
		baseline === null
			? {
					schema: 1,
					project,
					base: null,
					best: null,
					versions: [],
					requirements: [],
					references: null,
				}
			: ledgerSchema.parse(JSON.parse(baseline));
	if (initial.project !== project) throw conflict();
	const previewPath = (id: string) => joinVaultPath(dir, `${id}.png`);
	return {
		initial,
		async save(ledger: Ledger, signal: AbortSignal, preview?: string) {
			if (!matchesVault(vault, getVaultPath())) throw conflict();
			signal.throwIfAborted();
			if (baseline === null) await createVaultDirectory(dir);
			const version = ledger.versions.at(-1);
			if (version && preview) {
				const image = dataUrlToPromptImage(preview);
				if (image?.mimeType !== "image/png") throw conflict();
				const png = await promptImageToFile(image).arrayBuffer();
				await writeVaultBytes(previewPath(version.id), new Uint8Array(png));
			}
			signal.throwIfAborted();
			const next = JSON.stringify(ledgerSchema.parse(ledger));
			if (!(await commitVaultText(path, baseline, next))) throw conflict();
			baseline = next;
		},
		async preview(version: FigureVersion) {
			const bytes = await readVaultBytes(previewPath(version.id));
			return readBlobAsDataUrl(new Blob([bytes], { type: "image/png" }));
		},
		async publish(version: FigureVersion) {
			if (
				!matchesVault(vault, getVaultPath()) ||
				!baseline ||
				(await readVaultFile(path)) !== baseline
			)
				throw conflict();
			const prefix = `figures/agentero-method-${version.id}`;
			const file = joinVaultPath(dirnameOf(root), prefix);
			const source = `${file}.${formats[version.format]}`;
			const png = `${file}.png`;
			const bytes = await readVaultBytes(previewPath(version.id));
			if (
				version.format !== "image" &&
				!(await createVaultFile(source, version.source)) &&
				(await readVaultFile(source)) !== version.source
			)
				throw conflict();
			// A later insertion may encounter files the author edited outside Agentero.
			if (await vaultPathExists(png)) {
				const current = await readVaultBytes(png);
				if (
					current.length !== bytes.length ||
					!current.every((v, i) => v === bytes[i])
				)
					throw conflict();
			} else await writeVaultBytes(png, bytes);
			return `${prefix}.png`;
		},
	};
}
