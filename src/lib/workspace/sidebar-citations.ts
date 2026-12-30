import { commands } from "@/generated/bindings";
import i18n from "@/i18n";
import { resolvePdfCitation } from "@/lib/agent/api";
import { isAgentCitationHref } from "@/lib/agent/citation-href";
import { errorText } from "@/lib/core/error";
import {
	beginPdfNavigation,
	completePdfNavigation,
	type PdfNavigationTarget,
} from "@/lib/pdf/pending-pdf-page";
import { callCommandResult } from "@/lib/platform/ipc";
import { notifyError } from "@/lib/platform/notify";
import { normalizePathKey } from "@/lib/vault/path";
import { getVaultPath, vaultLoadGeneration } from "@/lib/vault/store";
import {
	type ResolvedAgentReference,
	resolveAgentReference,
} from "@/lib/workspace/agent-reference";
import {
	readSidebarFile,
	sidebarFileTarget,
	sidebarPaperPdf,
	sidebarPdfPageCount,
} from "@/lib/workspace/sidebar-files";
import { openOrActivateSidebarTarget } from "@/lib/workspace/sidebar-tabs";
import { markdownEditorFor } from "@/lib/workspace/viewer/markdown-editor-registry";
import {
	citationNavigationTarget,
	citationResolveFailedMessage,
	evidenceLinkFragment,
	openCitation,
} from "@/lib/workspace/viewer-actions";

let clickId = 0;
let trackedVaultGeneration = -1;
const lastOpenedClick = new Map<string, number>();

export async function openSidebarCitation(
	source: string,
	sourceVault?: string,
) {
	const reference = resolveAgentReference(source, getVaultPath());
	if (!reference) return;
	if (reference.kind === "web") {
		openCitation(reference.href);
		return;
	}
	const vault = getVaultPath();
	if (
		!vault ||
		(sourceVault && normalizePathKey(sourceVault) !== normalizePathKey(vault))
	) {
		notifyError(i18n.t("app:errors.openVaultForLinks"));
		return;
	}
	const generation = vaultLoadGeneration();
	if (trackedVaultGeneration !== generation) {
		trackedVaultGeneration = generation;
		lastOpenedClick.clear();
	}
	const id = ++clickId;
	const sameVault = () =>
		vaultLoadGeneration() === generation && getVaultPath() === vault;
	let targetKey: string | undefined;
	const canOpen = () =>
		sameVault() && (!targetKey || id >= (lastOpenedClick.get(targetKey) ?? 0));
	try {
		let targetReference: ResolvedAgentReference = reference;
		let line: unknown;
		if (reference.kind === "evidence") {
			const evidence = await callCommandResult(() =>
				commands.agentResolveEvidence(vault, reference.href),
			);
			if (evidence.status === "error") throw new Error(evidence.error.message);
			const { fragment, line: evidenceLine } = evidenceLinkFragment(
				evidence.data[1],
			);
			const resolved = resolveAgentReference(
				`${evidence.data[0]}#${fragment}`,
				vault,
			);
			if (resolved?.kind !== "vault")
				throw new Error(i18n.t("app:sidebarTabs.unsupportedFile"));
			targetReference = resolved;
			line = evidenceLine;
		}
		if (!canOpen()) return;
		if (targetReference.kind !== "vault")
			throw new Error(i18n.t("app:sidebarTabs.unsupportedFile"));
		const rel = targetReference.vaultRelPath;
		const { fragment } = targetReference;
		let target = sidebarFileTarget(vault, rel);
		let jump: PdfNavigationTarget | undefined;
		const citation = `${rel}#${fragment}`;
		if (fragment && (target?.kind === "pdf" || isAgentCitationHref(citation))) {
			const page =
				target?.kind === "pdf" ? /^page=([1-9]\d*)$/i.exec(fragment) : null;
			if (page) jump = { page: Number(page[1]) };
			else {
				const resolved = await resolvePdfCitation(vault, citation).catch(() => {
					throw new Error(citationResolveFailedMessage(citation));
				});
				if (!canOpen()) return;
				jump = citationNavigationTarget(resolved);
				const paper = resolved.paperPath
					? await sidebarPaperPdf(vault, resolved.paperPath)
					: null;
				target = paper ?? (target?.kind === "pdf" ? target : null);
			}
		} else if (!target && /^papers\//.test(rel)) {
			target = await sidebarPaperPdf(vault, rel);
		}
		if (!target) throw new Error(i18n.t("app:sidebarTabs.unsupportedFile"));
		targetKey = `${target.kind}:${target.vaultRelPath}`;
		if (!canOpen()) return;
		const file = await readSidebarFile(vault, target);
		if (
			jump &&
			(!file.pdfBytes ||
				!Number.isSafeInteger(jump.page) ||
				jump.page < 1 ||
				jump.page > (await sidebarPdfPageCount(file.pdfBytes)))
		) {
			throw new Error(citationResolveFailedMessage(citation));
		}
		const viewId = await openOrActivateSidebarTarget(target, {
			file,
			canOpen,
			onOpen: (viewId) => {
				if (targetKey) lastOpenedClick.set(targetKey, id);
				if (jump) completePdfNavigation(beginPdfNavigation(viewId), jump);
			},
		});
		if (!viewId || !canOpen()) return;
		if (target.kind === "notes" && typeof line === "number") {
			for (let attempt = 0; attempt < 60 && canOpen(); attempt++) {
				if (markdownEditorFor(viewId)?.revealLine?.(line)) break;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
		}
	} catch (error) {
		if (sameVault()) notifyError(errorText(error));
	}
}
