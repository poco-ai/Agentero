import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { bridgeRpc } from "@/lib/bridge/client";
import { prepareBridgePaperPdf } from "@/lib/bridge/pdf";
import type { PaperMetadata } from "@/lib/paper/types";
import { pdfSha256 } from "@/lib/pdf/reflow/cache-utils";
import { notifyError } from "@/lib/platform/notify";
import { type PinnedPaper, savePin } from "../offline-library";

async function downloadPaper(
	scope: string,
	paper: PaperMetadata,
	url: string | undefined,
	signal: AbortSignal,
	report: (progress: number) => void,
) {
	let blob: Blob;
	let sha256: string | undefined;
	let pdfPath: string | undefined;
	if (url) {
		const res = await fetch(url, { signal, cache: "reload" });
		if (!res.ok) throw new Error();
		blob = await res.blob();
	} else {
		const verified = await bridgeRpc<PaperMetadata>("paper_get", {
			path: paper.path,
		});
		signal.throwIfAborted();
		if (verified.id !== paper.id) throw new Error("paper_conflict");
		const prepared = await prepareBridgePaperPdf(paper.path, signal, scope);
		blob =
			prepared.cached ??
			(await prepared.download(({ loaded, total }) =>
				report(Math.round((100 * loaded) / total)),
			));
		pdfPath = prepared.file.path;
		sha256 = prepared.file.sha256;
	}
	signal.throwIfAborted();
	if (!(await blob.slice(0, 1024).text()).includes("%PDF-")) throw new Error();
	// Persist the verified bytes, not a Blob, to avoid stalled WebKit transactions.
	const buffer = await blob.arrayBuffer();
	if (globalThis.crypto?.subtle) {
		const digest = await pdfSha256(buffer);
		if (sha256 && digest !== sha256) throw new Error();
		sha256 = digest;
	}
	const pin: PinnedPaper = {
		paper,
		source: url ? "remote" : "bridge",
		pinnedAt: Date.now(),
		size: blob.size,
		sha256,
		pdfPath,
	};
	signal.throwIfAborted();
	await savePin(scope, pin, buffer, signal);
	return pin;
}

// Transfers belong to a library, so closing a sheet or changing tabs is safe.
export function useMobileDownloads(
	scope: string,
	onPin: (id: string, pin: PinnedPaper) => void,
) {
	const { t } = useTranslation("mobile");
	const tasks = useRef(new Map<string, AbortController>());
	const [progress, setProgress] = useState(new Map<string, number>());
	useEffect(() => {
		const pending = tasks.current;
		return () => {
			for (const task of pending.values()) task.abort();
			pending.clear();
		};
	}, []);

	async function start(paper: PaperMetadata, url?: string) {
		const id = paper.id;
		if (tasks.current.has(id)) return;
		const task = new AbortController();
		tasks.current.set(id, task);
		const report = (value: number) => {
			if (!task.signal.aborted)
				setProgress((prev) => new Map(prev).set(id, value));
		};
		report(0);
		try {
			const pin = await downloadPaper(scope, paper, url, task.signal, report);
			if (tasks.current.get(id) === task) onPin(id, pin);
		} catch (error) {
			if (!task.signal.aborted) {
				notifyError(
					error instanceof Error && error.message.includes("paper_conflict")
						? t("shelf.conflict")
						: t("shelf.downloadFailed"),
					{ description: paper.title },
				);
			}
		} finally {
			if (tasks.current.delete(id)) {
				setProgress((prev) => {
					const next = new Map(prev);
					next.delete(id);
					return next;
				});
			}
		}
	}
	return {
		start,
		progress,
		cancel: (id: string) => tasks.current.get(id)?.abort(),
	};
}
