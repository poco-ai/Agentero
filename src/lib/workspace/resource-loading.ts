import i18n from "@/i18n";
import { matchesVault } from "@/lib/core/path";
import {
	findLocalPdfPath,
	isRemoteArxivPath,
	loadPaperMetadata,
	localFileToArrayBuffer,
} from "@/lib/paper";
import { notifyError } from "@/lib/platform/notify";
import {
	currentVaultSession,
	getVaultPath,
	vaultLoadGeneration,
	vaultStore,
} from "@/lib/vault/store";
import { getTabs, setTabs, updateTab } from "@/lib/workspace/store";
import {
	basenameOf,
	type DocTab,
	loadTabResources,
	normalizeTabPath,
	patchFromTabResources,
	revokeTabMediaSources,
} from "./tabs";

const placeholderLoads = new Map<
	string,
	{ path: string; generation: number }
>();

export function pendingPlaceholderPath(id: string) {
	const load = placeholderLoads.get(id);
	return load?.generation === vaultLoadGeneration() ? load.path : undefined;
}

export function invalidatePlaceholder(id: string) {
	placeholderLoads.delete(id);
}

export async function loadPlaceholderResources(id: string, path: string) {
	const load = { path, generation: vaultLoadGeneration() };
	placeholderLoads.set(id, load);
	const { vaultPath, tree, paperFolders } = vaultStore.getState();
	const session = currentVaultSession();
	try {
		const tab = getTabs().find((tab) => tab.id === id);
		// A moved companion already knows its owner before the tree catches up.
		const folders =
			tab?.notesPath === path
				? [path.replace(/[\\/]NOTES\.md$/i, "")]
				: paperFolders;
		const res = await loadTabResources(path, vaultPath, tree, folders);
		const current = getTabs().find((tab) => tab.id === id);
		if (
			current?.path !== path ||
			placeholderLoads.get(id) !== load ||
			!session.isActive()
		) {
			revokeTabMediaSources(res);
			return;
		}
		const patch = patchFromTabResources(res, current);
		updateTab(id, patch);
		if (res.error)
			notifyError(
				res.error === "cannotPreview"
					? i18n.t("app:errors.cannotPreview", { name: basenameOf(path) })
					: res.error,
			);
		return { res, patch };
	} finally {
		if (placeholderLoads.get(id) === load) placeholderLoads.delete(id);
	}
}

const probingPaperPdf = new Map<string, Promise<void>>();

function canRefreshOpenPaperPdf(tab: DocTab): boolean {
	return (
		tab.kind === "paper" &&
		tab.loaded &&
		!tab.pdfBytes &&
		((tab.mode === "pdf" && !tab.pdfUrl?.startsWith("blob:")) ||
			(tab.mode === "html" && !tab.pdfUrl))
	);
}

/** Switch open readers to the local PDF after a download or a repeat open. */
export async function refreshOpenPaperPdf(paperDir: string): Promise<void> {
	const vaultPath = getVaultPath();
	if (
		!vaultPath ||
		isRemoteArxivPath(paperDir) ||
		!getTabs().some(canRefreshOpenPaperPdf)
	) {
		return;
	}
	const generation = vaultLoadGeneration();
	const key = normalizeTabPath(paperDir);
	const matches = (tab: DocTab) =>
		canRefreshOpenPaperPdf(tab) && normalizeTabPath(tab.path) === key;
	const stillInVault = () =>
		matchesVault(getVaultPath(), vaultPath) &&
		vaultLoadGeneration() === generation;

	// Assets may arrive while a click is probing the old directory. Wait
	// for that probe, then check again if the reader still lacks local bytes.
	const pending = probingPaperPdf.get(key);
	if (pending) await pending;
	if (!stillInVault() || probingPaperPdf.has(key) || !getTabs().some(matches)) {
		return;
	}

	const probe = (async () => {
		const path = await findLocalPdfPath(paperDir);
		if (!path || !stillInVault()) return;
		const [pdfBytes, meta] = await Promise.all([
			localFileToArrayBuffer(path),
			loadPaperMetadata(paperDir, vaultPath),
		]);
		if (!pdfBytes?.byteLength || !stillInVault()) return;

		setTabs((tabs) =>
			tabs.map((tab) =>
				matches(tab)
					? {
							...tab,
							mode: "pdf",
							pdfUrl: null,
							pdfBytes,
							paperMeta: meta ?? tab.paperMeta,
							title: meta?.title || tab.title,
						}
					: tab,
			),
		);
	})().finally(() => {
		probingPaperPdf.delete(key);
	});
	probingPaperPdf.set(key, probe);
	await probe;
}
