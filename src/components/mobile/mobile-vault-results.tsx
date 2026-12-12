import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@/components/ui/dialog";
import { bridgeRpc } from "@/lib/bridge/client";
import type {
	SearchHit_Serialize,
	VaultSearchResult_Serialize,
} from "@/lib/core/bindings";
import type { PaperMetadata } from "@/lib/paper/types";

export function MobileVaultResults({
	query,
	papers,
	onOpen,
}: {
	query: string;
	papers: PaperMetadata[];
	onOpen: (paper: PaperMetadata) => void;
}) {
	const { t } = useTranslation("mobile");
	const [result, setResult] = useState<VaultSearchResult_Serialize>();
	const [failed, setFailed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [preview, setPreview] = useState<{
		hit: SearchHit_Serialize;
		text?: string;
	}>();
	const search = async () => {
		setFailed(false);
		setBusy(true);
		try {
			setResult(
				await bridgeRpc<VaultSearchResult_Serialize>("vault_search", {
					query,
					limit: 30,
				}),
			);
		} catch {
			setFailed(true);
		} finally {
			setBusy(false);
		}
	};
	const show = async (hit: SearchHit_Serialize) => {
		setPreview({ hit });
		try {
			const text = await bridgeRpc<string>("vault_read_text", {
				path: hit.path,
			});
			setPreview((prev) => (prev?.hit === hit ? { hit, text } : prev));
		} catch {
			setPreview((prev) =>
				prev?.hit === hit ? { hit, text: t("shelf.previewFailed") } : prev,
			);
		}
	};
	return (
		<div className="border-b px-4 py-2">
			<Button
				variant="secondary"
				disabled={busy}
				onClick={() => (result ? setResult(undefined) : void search())}
			>
				{t(result ? "shelf.files" : "shelf.searchVault")}
				{result && ` · ${result.hits.length} ×`}
				{busy && "…"}
			</Button>
			{failed && <p role="alert">{t("shelf.searchFailed")}</p>}
			{result && (
				<div className="max-h-[40dvh] divide-y overflow-y-auto">
					{!result.hits.length && (
						<p className="py-2 text-muted-foreground text-sm">
							{t("shelf.noHits")}
						</p>
					)}
					{result.hits.map((hit) => {
						const paper =
							hit.paperPath && papers.find((p) => p.path === hit.paperPath);
						return (
							<div key={hit.path} className="flex items-center gap-2 py-2">
								<button
									type="button"
									className="min-w-0 flex-1 text-left"
									onClick={() => void show(hit)}
								>
									<span className="block truncate font-medium">
										{hit.title || hit.path}
									</span>
									<span className="line-clamp-2 select-text text-muted-foreground text-sm">
										{hit.snippet}
									</span>
								</button>
								{paper && (
									<Button variant="ghost" onClick={() => onOpen(paper)}>
										{t("shelf.open")}
									</Button>
								)}
							</div>
						);
					})}
					{result.truncated && <p>{t("shelf.truncated")}</p>}
				</div>
			)}
			{preview && (
				<Dialog
					open
					onOpenChange={(open) => {
						if (!open) setPreview(undefined);
					}}
				>
					<DialogContent
						className="max-h-[80dvh] overflow-y-auto"
						onTouchStart={(e) => e.stopPropagation()}
					>
						<DialogTitle className="break-all pr-6">
							{preview.hit.title || preview.hit.path}
						</DialogTitle>
						<DialogDescription className="break-all">
							{t("shelf.readOnly")} · {preview.hit.path}{" "}
							{preview.hit.line > 0 && ` · L${preview.hit.line}`}
						</DialogDescription>
						<blockquote className="select-text break-all border-l-2 pl-2">
							{preview.hit.snippet}
						</blockquote>
						<pre className="select-text whitespace-pre-wrap break-all text-base">
							{preview.text ?? "…"}
						</pre>
					</DialogContent>
				</Dialog>
			)}
		</div>
	);
}
